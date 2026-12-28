package ai.openclaw.app.ui.chat

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayConnectionHandoff
import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.GatewayTalkSetupIssue
import ai.openclaw.app.GatewayTalkSetupReadiness
import ai.openclaw.app.GatewayTalkSetupState
import ai.openclaw.app.GatewayTalkSetupTargetIssue
import ai.openclaw.app.MainActivity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.chat.ChatCacheScope
import ai.openclaw.app.chat.ChatCommandOutbox
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageCost
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxEnqueueResult
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatQuestionStatus
import ai.openclaw.app.chat.ChatThinkingLevelOption
import ai.openclaw.app.chat.OUTBOX_RENAME_CHANGED_ERROR
import ai.openclaw.app.chat.OUTBOX_RENAME_UNVERIFIED_ERROR
import ai.openclaw.app.chat.chatDeltaPayload
import ai.openclaw.app.chat.chatTerminalPayload
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.QuestionRecord
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.ui.BrowserNavigationRequest
import ai.openclaw.app.ui.FoldAwareContent
import ai.openclaw.app.ui.TabletopPaneBounds
import ai.openclaw.app.ui.UnifiedChatShellScreen
import ai.openclaw.app.ui.WindowDisplayFeatureSnapshot
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.testFold
import ai.openclaw.app.voice.TalkModeManager
import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ProviderInfo
import android.database.MatrixCursor
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Rect
import android.net.Uri
import android.os.Bundle
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inspector.WindowInspector
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.ComponentDialog
import androidx.activity.compose.LocalActivity
import androidx.activity.findViewTreeOnBackPressedDispatcherOwner
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MonotonicFrameClock
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCompositionContext
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.AbstractComposeView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.IdlingResource
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasAnySibling
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.FileProvider
import androidx.core.graphics.Insets
import androidx.core.os.LocaleListCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import androidx.test.platform.app.InstrumentationRegistry
import androidx.window.layout.DisplayFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowInfoTrackerDecorator
import androidx.window.layout.WindowLayoutInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.FlowCollector
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.putJsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowContentResolver
import org.robolectric.shadows.ShadowDialog
import org.robolectric.shadows.ShadowSpeechRecognizer
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.time.Duration
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.ceil
import kotlin.math.roundToInt

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w360dp-h800dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatComposerLayoutTest {
  @get:Rule
  val composeRule = createComposeRule()

  private val imageDecodeDispatcher = StandardTestDispatcher(TestCoroutineScheduler())
  private lateinit var app: NodeApp
  private lateinit var prefs: SecurePrefs
  private lateinit var runtime: NodeRuntime
  private lateinit var controller: ChatController
  private var originalRuntime: NodeRuntime? = null
  private val viewModelStore = ViewModelStore()
  private var originalAnimatorScale: String? = null
  private var renderedCanvasColor = Color.Unspecified
  private var renderedSheetColor = Color.Unspecified
  private var renderedPopoverColor = Color.Unspecified
  private lateinit var chatActivity: Activity
  private var chatRootView: AbstractComposeView? = null
  private lateinit var insetView: View
  private var observedBottomInsets: Pair<Int, Int>? = null
  private lateinit var renderedDensity: Density
  private val sheetFeatures = SheetFeatures()
  private lateinit var branchRootView: AbstractComposeView
  private lateinit var branchRootEffectJob: Job
  private var branchDiagnosticCase = "default"

  @Before
  @SuppressLint("RestrictedApi")
  fun setUp() {
    WindowInfoTracker.overrideDecorator(
      object : WindowInfoTrackerDecorator {
        override fun decorate(tracker: WindowInfoTracker): WindowInfoTracker =
          object : WindowInfoTracker by tracker {
            override fun windowLayoutInfo(activity: Activity): Flow<WindowLayoutInfo> = sheetFeatures
          }
      },
    )
    app = RuntimeEnvironment.getApplication() as NodeApp
    prefs = SecurePrefs(app, app.getSharedPreferences("chat-composer-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Chat)
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    controller =
      NodeRuntime::class.java
        .getDeclaredField("chat")
        .apply { isAccessible = true }
        .get(runtime) as ChatController
    originalRuntime = app.peekRuntime()
    setApplicationRuntime(runtime)
    originalAnimatorScale = Settings.Global.getString(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE)
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
  }

  @After
  @SuppressLint("RestrictedApi")
  fun tearDown() {
    try {
      onReaderCleanupThread {
        chatRootView?.let { root ->
          (root.parent as? ViewGroup)?.removeView(root)
          root.disposeComposition()
        }
      }
      viewModelStore.clear()
      closeNodeRuntimeTestFixture(runtime)
    } finally {
      setApplicationRuntime(originalRuntime)
      AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
      Settings.Global.putString(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalAnimatorScale)
      NativeStringResources.install(app)
      WindowInfoTracker.reset()
    }
  }

  @Test
  fun compactComposerRetainsSeparateMinimumTouchTargets() {
    val height = mutableStateOf(720.dp)
    showChat(viewportWidth = 320.dp, viewportHeight = { height.value })
    composerEditor().performTextReplacement("Touch target draft")
    composeRule.onNodeWithContentDescription(nativeString("Details")).assertDoesNotExist()
    assertComposerControlsVisible(primaryAction = "Send")

    composeRule.runOnIdle { height.value = 180.dp }
    composeRule.onNodeWithContentDescription(nativeString("Details")).assertIsDisplayed()
    assertComposerControlsVisible(primaryAction = "Send")
    composerEditor().assertTextEquals("Touch target draft")

    composeRule.runOnIdle { height.value = 720.dp }
    composeRule.onNodeWithContentDescription(nativeString("Details")).assertDoesNotExist()
    assertComposerControlsVisible(primaryAction = "Send")
  }

  @Test
  fun placeholderFollowsComposerOwnerWithoutChangingBoundDrafts() {
    val scale = mutableStateOf(1f)
    val model = showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp }, fontScale = { scale.value })
    val agents = ReflectionHelpers.getField<MutableStateFlow<List<GatewayAgentSummary>>>(runtime, "_gatewayAgents")
    val handoff = ReflectionHelpers.getField<MutableStateFlow<GatewayConnectionHandoff>>(runtime, "gatewayConnectionHandoffState")
    val originalSession = model.chatSessionKey.value
    val originalGateway = model.activeGatewayStableId.value
    val editor = composerEditor()
    val missing = mutableListOf<String>()

    fun observe(
      name: String,
      placeholder: String,
    ) {
      captureComposerProof(name)
      if (composeRule.onAllNodesWithText(placeholder, useUnmergedTree = true).fetchSemanticsNodes().isEmpty()) {
        missing += "$name: $placeholder"
      }
    }

    composeRule.runOnIdle {
      agents.value = listOf(GatewayAgentSummary("main", "Atlas", null), GatewayAgentSummary("lyra", "Lyra", null))
    }
    observe("agent-atlas", "Message Atlas")
    val atlasOwner = model.captureChatShareOwner()
    editor.performTextReplacement("  Atlas draft\nkeep spacing  ")
    composeRule.runOnIdle { model.switchChatSession("agent:lyra:placeholder", "lyra") }
    observe("agent-lyra", "Message Lyra")
    editor.performTextReplacement("Lyra draft")
    composeRule.runOnIdle { model.switchChatSession(originalSession, "main") }
    editor.assertTextEquals("  Atlas draft\nkeep spacing  ")
    composeRule.runOnIdle {
      assertEquals(atlasOwner, model.captureChatShareOwner())
      agents.value = agents.value.map { if (it.id == "main") it.copy(name = "Atlas Research and Accessibility Assistant") else it }
      scale.value = 2f
    }
    editor.assertTextEquals("  Atlas draft\nkeep spacing  ")
    editor.performTextReplacement("")
    observe("long-name-large-font", "Message Atlas Research and Accessibility Assistant")
    assertComposerControlsVisible(primaryAction = null)
    composeRule.runOnIdle {
      scale.value = 1f
      handoff.value = GatewayConnectionHandoff(pending = true)
    }
    observe("gateway-handoff", "Message")
    composeRule.runOnIdle {
      agents.value = emptyList()
      prefs.gatewayRegistry.upsert(GatewayRegistryEntry("placeholder-other-gateway", GatewayRegistryEntryKind.DISCOVERED, "Other gateway"))
      prefs.gatewayRegistry.setActive("placeholder-other-gateway")
      handoff.value = GatewayConnectionHandoff()
    }
    observe("gateway-no-catalog", "Message main")
    composeRule.runOnIdle { agents.value = listOf(GatewayAgentSummary("main", "Orion", null)) }
    observe("gateway-orion", "Message Orion")
    composeRule.runOnIdle {
      agents.value = emptyList()
      prefs.gatewayRegistry.setActive(originalGateway)
    }
    val operatorSession = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
    val onDisconnected = ReflectionHelpers.getField<(String) -> Unit>(operatorSession, "onDisconnected")
    composeRule.runOnIdle { onDisconnected("Offline") }
    observe("offline-owner", "Message main")
    editor.performTextReplacement("Offline draft")
    editor.assertTextEquals("Offline draft")
    composeRule.runOnIdle { model.switchChatSession("agent:lyra:placeholder", "lyra") }
    editor.assertTextEquals("Lyra draft")
    editor.performTextReplacement("")
    observe("offline-lyra", "Message lyra")
    assertTrue("Missing owner-bound placeholders: $missing", missing.isEmpty())
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun fullWidthEditorKeepsItsOriginAndIdentityWithOneToolbarRow() {
    val width = mutableStateOf(360.dp)
    val fontScale = mutableStateOf(1f)
    showChat(currentViewportWidth = { width.value }, viewportHeight = { 720.dp }, fontScale = { fontScale.value }, useChatShell = true)
    val editor = composerEditor()
    val editorId = editor.fetchSemanticsNode().id
    editor.performClick()
    applyChatImeInsets()

    fun assertToolbarOrder(primaryAction: String) {
      val left =
        listOf("Add attachment", "Model", "Thinking").map { label ->
          composeRule.onNodeWithContentDescription(nativeString(label)).getUnclippedBoundsInRoot()
        }
      val mic =
        composeRule
          .onNode(SemanticsMatcher("dictation control") { it.config.getOrNull(SemanticsActions.OnClick)?.label == nativeString("Dictation") })
          .getUnclippedBoundsInRoot()
      val primary = composeRule.onNodeWithContentDescription(nativeString(primaryAction)).getUnclippedBoundsInRoot()
      (left + listOf(mic, primary)).zipWithNext().forEach { (first, second) ->
        assertTrue("Toolbar actions follow +, model, effort, mic, primary", first.right <= second.left)
        assertEquals("Toolbar actions stay in one row", first.top.value, second.top.value, 1f)
      }
      assertEquals("The model starts beside +", left[0].right.value, left[1].left.value, 1f)
      assertEquals("Effort stays beside the model", left[1].right.value, left[2].left.value, 1f)
      val modelLabel = composeRule.onNodeWithText("GPT-5.2", useUnmergedTree = true).getUnclippedBoundsInRoot()
      assertEquals("The model label is centered with the toolbar icons", ((primary.top + primary.bottom) / 2).value, ((modelLabel.top + modelLabel.bottom) / 2).value, 1f)
      assertTrue("The complete toolbar stays above the IME", primary.bottom <= 500.dp)
    }

    for ((viewportWidth, scale) in listOf(360.dp to 1f, 320.dp to 1f, 320.dp to 2f)) {
      composeRule.runOnIdle {
        width.value = viewportWidth
        fontScale.value = scale
      }
      editor.performTextReplacement("")
      val surface = composeRule.onNodeWithTag("chat-composer-surface").getUnclippedBoundsInRoot()
      val empty = editor.getUnclippedBoundsInRoot()
      val hint = composeRule.onNodeWithText(nativeString("Message \$agentName", "Molty"), useUnmergedTree = true)
      val hintBounds = hint.getUnclippedBoundsInRoot()
      val hintLayouts = mutableListOf<TextLayoutResult>()
      hint.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(hintLayouts)) }
      val hintBaseline = hintBounds.top - surface.top + with(composeRule.density) { hintLayouts.single().firstBaseline.toDp() }
      assertTrue("Editor must use the full writing area", empty.right - empty.left >= surface.right - surface.left - 32.dp)

      for ((state, draft) in listOf("empty" to "", "single" to "Message", "two" to "Message\nSecond", "multi" to "Message\nSecond\nThird\nFourth\nFifth\nSixth")) {
        editor.performTextReplacement(draft)
        val bounds = editor.getUnclippedBoundsInRoot()
        val currentSurface = composeRule.onNodeWithTag("chat-composer-surface").getUnclippedBoundsInRoot()
        val layouts = mutableListOf<TextLayoutResult>()
        editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
        val firstBaseline = bounds.top - currentSurface.top + with(composeRule.density) { layouts.single().firstBaseline.toDp() }
        captureComposerProof("${viewportWidth.value.toInt()}-${scale.toInt()}x-$state")
        assertEquals("Hint and draft share the horizontal origin", hintBounds.left.value, bounds.left.value, 1f)
        assertEquals("The top text inset stays stable as the draft grows", (empty.top - surface.top).value, (bounds.top - currentSurface.top).value, 1f)
        assertEquals("The first baseline stays stable relative to the composer", hintBaseline.value, firstBaseline.value, 1f)
        assertEquals("Resizing must retain the same editor", editorId, editor.fetchSemanticsNode().id)
        editor.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString(draft))).assertIsFocused()
        val primaryAction = if (draft.isEmpty()) "Stop" else "Send"
        assertComposerControlsVisible(primaryAction = primaryAction)
        assertToolbarOrder(primaryAction)
        assertTrue("The editor stays above the IME", bounds.bottom <= 500.dp)
      }
    }
  }

  @Test
  @Config(qualifiers = "w1000dp-h1000dp-hdpi")
  fun tabletopEnforcesPixelFloorsAndUsesTranslatedPostInsetBoundsOnce() {
    val width = mutableStateOf(320.dp)
    val height = mutableStateOf(720.dp)
    val scale = mutableStateOf(1f)
    val offset = mutableStateOf(IntOffset(40, 60))
    val direction = mutableStateOf(LayoutDirection.Ltr)
    val folds = mutableStateOf(emptyList<DisplayFeature>())
    showChat(
      viewportHeight = { height.value },
      fontScale = { scale.value },
      useChatShell = true,
      currentViewportWidth = { width.value },
      displayFeatures = { folds.value },
      viewportOffset = { offset.value },
      layoutDirection = { direction.value },
    )
    val editor = composerEditor()
    editor.performClick().performTextReplacement("Pixel floor draft")
    val editorId = editor.fetchSemanticsNode().id

    fun insets(
      top: Int,
      visibleBottom: Int,
    ) {
      composeRule.runOnIdle {
        ViewCompat.dispatchApplyWindowInsets(
          insetView,
          WindowInsetsCompat
            .Builder()
            .setInsets(WindowInsetsCompat.Type.statusBars(), Insets.of(0, top, 0, 0))
            .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, insetView.height - visibleBottom))
            .setVisible(WindowInsetsCompat.Type.ime(), visibleBottom < insetView.height)
            .build(),
        )
      }
      composeRule.waitForIdle()
    }
    insets(0, insetView.height)
    val initialViewport = chatWindowBounds(composeRule.onNodeWithTag("chat-viewport"))
    assertTrue("The translated fixture must fit inside a stationary full window: $initialViewport, ${insetView.width}x${insetView.height}", initialViewport.right <= insetView.width && initialViewport.bottom <= insetView.height)
    for (font in listOf(1f, 2f)) {
      composeRule.runOnIdle {
        scale.value = font
        folds.value = emptyList()
        height.value = 720.dp
      }
      composeRule.waitForIdle()
      val density = renderedDensity
      val touch = with(density) { 48.dp.roundToPx() }
      val pad = with(density) { 10.dp.roundToPx() }
      val gap = with(density) { 8.dp.roundToPx() }
      val fullLayouts = mutableListOf<TextLayoutResult>()
      editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(fullLayouts)) }
      val fullLineHeight = ceil(fullLayouts.single().getLineBottom(0) - fullLayouts.single().getLineTop(0)).toInt()
      val textInput = fullLayouts.single().layoutInput
      val measurer = TextMeasurer(textInput.fontFamilyResolver, density, textInput.layoutDirection)
      // Use the real font metrics, including nonlinear scaling and the font's minimum line box.
      val projectLine = measurer.measure("Project", style = textInput.style.copy(fontSize = 11.sp, lineHeight = 13.sp, fontWeight = FontWeight.Normal)).size.height
      val titleLine = measurer.measure("Chat", style = textInput.style.copy(fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)).size.height
      val readerLine = measurer.measure("Reader", style = textInput.style.copy(fontSize = 14.sp, lineHeight = 19.sp)).size.height
      val readerFloor = maxOf(touch, readerLine)
      val upperFloor = maxOf(touch, projectLine + titleLine) + readerFloor + touch + pad * 2 + gap * 2
      val lowerFloor =
        maxOf(touch, with(density) { maxOf(fullLineHeight, ceil(22.sp.toPx()).toInt()) + 8.dp.roundToPx() + 4.dp.roundToPx() }) +
          touch + with(density) { 4.dp.roundToPx() * 2 } + pad * 2
      val widthFloor = with(density) { 320.dp.roundToPx() }
      for ((upper, lower, paneWidth) in listOf(
        Triple(upperFloor, lowerFloor, widthFloor),
        Triple(upperFloor - 1, lowerFloor, widthFloor),
        Triple(upperFloor, lowerFloor - 1, widthFloor),
        Triple(upperFloor, lowerFloor, widthFloor - 1),
        Triple(upperFloor, lowerFloor, widthFloor),
      )) {
        val top = offset.value.y + with(density) { 8.dp.roundToPx() }
        val hinge = Rect(offset.value.x, top + upper, offset.value.x + paneWidth, top + upper + 20)
        composeRule.runOnIdle {
          width.value = with(density) { paneWidth.toDp() }
          height.value = with(density) { (8.dp.roundToPx() + upper + 20 + lower).toDp() }
          folds.value = listOf(testFold(hinge))
        }
        editor.assertIsFocused().assertTextEquals("Pixel floor draft")
        assertEquals(editorId, editor.fetchSemanticsNode().id)
        val bounds = chatWindowBounds(editor)
        val fits = upper >= upperFloor && lower >= lowerFloor && paneWidth >= widthFloor
        if (fits) {
          assertTrue("Equality must allocate the lower plane: font=$font editor=$bounds hinge=$hinge floors=$upperFloor,$lowerFloor", bounds.top >= hinge.bottom)
          assertTrue(chatWindowBounds(readerHeaderControl("Show Sidebar")).bottom <= hinge.top)
          assertTrue("Reserve a real reader band", chatWindowBounds(readerTranscript()).height >= readerFloor)
          assertComposerControlsVisible(primaryAction = "Send")
          val layouts = mutableListOf<TextLayoutResult>()
          editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
          val line = layouts.single()
          assertTrue(
            "The complete real text line fits at the exact floor: font=$font density=$density editor=$bounds textSize=${line.size} line=${line.getLineTop(0)}..${line.getLineBottom(0)} lower=$lowerFloor touch=$touch",
            bounds.height >= ceil(line.getLineBottom(0) - line.getLineTop(0)).toInt(),
          )
          val caret = visibleCaret(editor, line)
          assertTrue("The complete caret fits at equality: $caret in $bounds", caret.top >= 0 && caret.bottom <= bounds.height && caret.left >= 0 && caret.right <= bounds.width)
          val send = chatWindowBounds(composeRule.onNodeWithContentDescription(nativeString("Send")))
          assertTrue("The full target fits at equality", send.height >= touch && send.top >= hinge.bottom && send.bottom <= offset.value.y + with(density) { height.value.roundToPx() })
        } else {
          assertTrue("One physical pixel below a floor must use the larger safe upper pane: font=$font bounds=$bounds hinge=$hinge panes=$upper,$lower,$paneWidth floors=$upperFloor,$lowerFloor,$widthFloor", bounds.bottom <= hinge.top)
        }
      }
    }

    // Independent window-coordinate receipt: the content host moves, while bars/IME stay fixed.
    composeRule.runOnIdle {
      scale.value = 1f
      width.value = with(renderedDensity) { 900.toDp() }
      height.value = with(renderedDensity) { 800.toDp() }
      folds.value = listOf(testFold(Rect(0, 430, insetView.width, 450)))
    }
    insets(100, 700)
    var bounds = chatWindowBounds(editor)
    assertTrue("Do not subtract the IME twice: $bounds", bounds.top >= 450 && bounds.bottom <= 700)
    for (rtl in listOf(LayoutDirection.Rtl, LayoutDirection.Ltr)) {
      composeRule.runOnIdle {
        offset.value = IntOffset(60, 80)
        direction.value = rtl
      }
      bounds = chatWindowBounds(editor)
      assertTrue("Ancestor movement must use this frame's physical origin: $bounds", bounds.left >= 60 && bounds.right <= 960 && bounds.top >= 450 && bounds.bottom <= 700)
      editor.assertIsFocused()
      assertEquals(editorId, editor.fetchSemanticsNode().id)
    }
    insets(100, 470)
    assertTrue("A keyboard leaving no useful lower plane uses the safe upper pane", chatWindowBounds(editor).bottom <= 430)
    editor.assertIsFocused().assertTextEquals("Pixel floor draft")
    insets(100, 700)
    assertTrue(chatWindowBounds(editor).top >= 450)
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "chat",
        buildJsonObject {
          put("sessionKey", JsonPrimitive(controller.sessionKey.value))
          put("runId", JsonPrimitive("android-screenshot-active-run"))
          put("state", JsonPrimitive("error"))
          put("errorMessage", JsonPrimitive(List(40) { "Recoverable tabletop status line ${it + 1}" }.joinToString("\n")))
        }.toString(),
      )
    }
    composeRule.onAllNodesWithText(nativeString("Chat needs attention")).assertCountEquals(1)
    val status = composeRule.onNode(hasScrollAction() and hasAnyDescendant(hasText(nativeString("Chat needs attention"))))
    val statusBounds = chatWindowBounds(status)
    assertTrue("Long status must stay in its bounded upper remainder", statusBounds.bottom <= 430 && statusBounds.height > 0)
    assertTrue("Status cannot consume the reader floor", chatWindowBounds(readerTranscript()).height >= with(renderedDensity) { 48.dp.roundToPx() })
    status.performTouchInput { swipeUp() }
    assertTrue(chatWindowBounds(editor).top >= 450)
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun tabletopKeepsReadingCompositionAndDetailsThroughImeFallback() {
    val folds = mutableStateOf(emptyList<DisplayFeature>())
    withReaderHistory(
      assistantCount = 24,
      viewportWidth = 720.dp,
      viewportHeight = { 720.dp },
      useChatShell = true,
      displayFeatures = { folds.value },
    ) { model ->
      val editor = composerEditor()
      editor.performClick().performTextReplacement("original tail")
      editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(0, 8, false)) }
      val editorId = editor.fetchSemanticsNode().id
      val connection = composeRule.runOnIdle { checkNotNull(insetView.onCreateInputConnection(EditorInfo())) }
      composeRule.runOnIdle { connection.setComposingText("fold", 1) }
      editor.assertTextEquals("fold tail")
      val transcript = readerTranscript()
      val readerId = transcript.fetchSemanticsNode().id
      transcript.performTouchInput { swipeDown() }
      assertTrue(transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f)
      composeRule.runOnIdle { folds.value = listOf(testFold(Rect(0, 540, insetView.width, 560))) }
      editor.assertIsFocused()
      composeRule.runOnIdle { connection.setComposingText("kept", 1) }
      editor.assertTextEquals("kept tail")
      assertEquals("The live composing range must survive placement, not append a new word", TextRange(4), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      composeRule.runOnIdle { connection.finishComposingText() }
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertEquals(readerId, transcript.fetchSemanticsNode().id)
      assertTrue("Posture must not jump the reading viewport to latest", transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f)
      readerHeaderControl("Jump to latest").assertIsDisplayed()
      assertTrue(chatWindowBounds(readerHeaderControl("Show Sidebar")).bottom <= 540)
      composeRule.onNodeWithContentDescription(nativeString("Details")).performClick()
      val details = composeRule.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Details")))
      assertTrue(chatWindowBounds(details).top >= 560)
      composeRule.runOnIdle { folds.value = listOf(testFold(Rect(0, 300, insetView.width, 320))) }
      details.assertIsDisplayed()
      composeRule.onAllNodesWithContentDescription(nativeString("Jump to latest")).assertCountEquals(1)
      val owner = model.captureChatShareOwner()
      composeRule.runOnIdle {
        connection.commitText("hidden", 1)
        dispatchHardwareKey(insetView, KeyEvent.KEYCODE_ENTER)
      }
      composeRule.runOnIdle {
        assertEquals("Details keeps the same hidden-input guard after relocation", "kept tail", model.chatComposerState.textDrafts[owner])
        assertFalse(owner in model.chatComposerState.sendStates.value)
      }
      composeRule.runOnIdle { folds.value = listOf(testFold(Rect(0, 540, insetView.width, 560))) }
      applyChatImeInsets()
      assertTrue("Open Details must move into the truthful safe fallback", chatWindowBounds(details).bottom <= 540)
      composeRule.onNodeWithContentDescription(nativeString("Close")).performClick()
      editor.assertIsEnabled().assertTextEquals("kept tail")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      composeRule.runOnIdle {
        ViewCompat.dispatchApplyWindowInsets(insetView, WindowInsetsCompat.Builder().build())
        folds.value = emptyList()
      }
      editor.performClick()
      composeRule.runOnIdle { dispatchHardwareKey(insetView, KeyEvent.KEYCODE_X) }
      editor.assertTextEquals("kept tailx")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertEquals(readerId, transcript.fetchSemanticsNode().id)
      readerHeaderControl("Jump to latest").assertIsDisplayed().performClick()
      assertEquals(0f, transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value(), 0f)
      assertReaderMessageVisible("OpenClaw", "Reader answer 24")
    }
  }

  private fun chatWindowBounds(node: SemanticsNodeInteraction): IntRect {
    val bounds = node.getUnclippedBoundsInRoot()
    val origin = IntArray(2).also(insetView::getLocationInWindow)
    return with(composeRule.density) {
      IntRect(
        bounds.left.roundToPx() + origin[0],
        bounds.top.roundToPx() + origin[1],
        bounds.right.roundToPx() + origin[0],
        bounds.bottom.roundToPx() + origin[1],
      )
    }
  }

  @Test
  fun shortLoadedHistoryDoesNotOfferJumpWhenBothRowsFit() {
    withReaderHistory(assistantCount = 1) {
      assertReaderMessageVisible("You", "Reader prompt")
      assertReaderMessageVisible("OpenClaw", "Reader answer 1")
      val range = readerTranscript().fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
      assertEquals("The short transcript starts at its latest edge", 0f, range.value(), 0f)
      assertEquals("The complete short transcript fits without scrolling", 0f, range.maxValue(), 0f)
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()
    }
  }

  @Test
  fun confirmedBeginningStaysVisibleWhileRefreshingGatewaySettings() {
    val releaseHistory = CompletableDeferred<Unit>()
    var refreshing = false
    withReaderHistory(
      assistantCount = 1,
      historyReply = { history ->
        if (refreshing) releaseHistory.await()
        JsonObject(history + ("hasMore" to JsonPrimitive(false)))
      },
    ) { model ->
      val beginning = composeRule.onNodeWithText(nativeString("Beginning of conversation"))
      beginning.assertIsDisplayed()
      try {
        composeRule.runOnIdle {
          refreshing = true
          controller.handleGatewayEvent("config.changed", "{}")
        }
        composeRule.waitUntil { model.chatHistoryLoading.value }
        beginning.assertIsDisplayed()
      } finally {
        releaseHistory.complete(Unit)
      }
    }
  }

  @Test
  fun overflowingLoadedHistoryStartsAtLatestAndManualReadingOffersJump() {
    withReaderHistory(assistantCount = 24) {
      val transcript = readerTranscript()
      val before = transcript.getUnclippedBoundsInRoot()
      val initialRange = transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
      assertEquals("The overflowing transcript must start at the latest reply", 0f, initialRange.value(), 0f)
      assertTrue("The sibling remains overflowing at the latest edge", initialRange.maxValue() > 0f)
      assertReaderMessageVisible("OpenClaw", "Reader answer 24")
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()

      transcript.performTouchInput { swipeDown() }
      composeRule.waitForIdle()
      assertTrue(
        "Manual reading must move above the latest reply",
        transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f,
      )
      assertReaderHeaderControl("Jump to latest")
      readerHeaderControl("Jump to latest").performClick()
      composeRule.waitForIdle()

      assertReaderMessageVisible("OpenClaw", "Reader answer 24")
      val range = transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
      assertEquals("Jump reaches the latest edge", 0f, range.value(), 0f)
      assertTrue("The sibling remains overflowing after Jump", range.maxValue() > 0f)
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()
      val after = transcript.getUnclippedBoundsInRoot()
      assertEquals("Using Jump does not change the transcript viewport", before, after)
    }
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun compactDetailsJumpsToRefreshedLatestAndRetiresTheAction() {
    val height = mutableStateOf(720.dp)
    val additionalMessages = MutableStateFlow<List<String>>(emptyList())
    withReaderHistory(
      assistantCount = 24,
      viewportWidth = 720.dp,
      viewportHeight = { height.value },
      useChatShell = true,
      additionalAssistantMessages = { additionalMessages.value },
    ) { model ->
      val editor = composerEditor()
      editor.performTextReplacement("Reader draft")
      val editorId = editor.fetchSemanticsNode().id
      val transcript = readerTranscript()
      val readerId = transcript.fetchSemanticsNode().id
      transcript.performTouchInput { swipeDown() }
      composeRule.waitForIdle()
      assertTrue(
        "Manual reading must move away from latest before opening Details",
        transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f,
      )
      assertReaderHeaderControl("Jump to latest")
      applyChatImeInsets()
      composeRule.runOnIdle { height.value = 440.dp }
      composeRule.onNodeWithContentDescription(nativeString("Details")).assertIsDisplayed().performClick()
      readerHeaderControl("Jump to latest").assertIsDisplayed().assertIsEnabled()

      val detailsPane = SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Details"))
      val compactViewport = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
      composeRule.runOnIdle { height.value = 720.dp }
      composeRule.waitForIdle()
      val grownViewport = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
      assertTrue(
        "The same viewport must grow while Details remains open",
        grownViewport.bottom - grownViewport.top > compactViewport.bottom - compactViewport.top,
      )
      composeRule.onNode(detailsPane).assertIsDisplayed()
      for (label in listOf("Show Sidebar", "Chat actions", "Jump to latest")) {
        val control = hasContentDescription(nativeString(label)) and hasClickAction() and hasAnyAncestor(hasTestTag("chat-viewport"))
        composeRule.onAllNodes(control).assertCountEquals(1)
        composeRule
          .onNode(control)
          .assertIsDisplayed()
          .assertIsEnabled()
          .assert(hasAnyAncestor(detailsPane))
      }
      assertEquals("Growth must retain the same reader", readerId, transcript.fetchSemanticsNode().id)

      val newest = "Reader newest after refresh"
      composeRule.runOnIdle { additionalMessages.value = listOf(newest) }
      readerHeaderControl("Chat actions").performClick()
      composeRule.onNode(hasText(nativeString("Refresh chat")) and hasClickAction()).performClick()
      composeRule.waitUntil {
        composeRule.runOnIdle {
          !model.chatHistoryLoading.value &&
            model.chatMessages.value
              .last()
              .content
              .any { it.text == newest }
        }
      }
      composeRule.onNode(detailsPane).assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Close")).assertIsDisplayed()
      readerHeaderControl("Jump to latest").assertIsDisplayed().performClick()
      composeRule.waitForIdle()

      composeRule.onNodeWithText(nativeString("Details")).assertDoesNotExist()
      editor.assertIsEnabled().assertTextEquals("Reader draft")
      assertEquals("Jump must retain the same editor", editorId, editor.fetchSemanticsNode().id)
      assertEquals("Refresh and Jump must retain the same reader", readerId, transcript.fetchSemanticsNode().id)
      for (label in listOf("Show Sidebar", "Chat actions")) {
        val control = hasContentDescription(nativeString(label)) and hasClickAction() and hasAnyAncestor(hasTestTag("chat-viewport"))
        composeRule.onAllNodes(control).assertCountEquals(1)
        assertReaderHeaderControl(label)
      }
      assertReaderMessageVisible("OpenClaw", newest)
      assertEquals(
        "Jump reaches the refreshed latest edge",
        0f,
        transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value(),
        0f,
      )
      composeRule.runOnIdle { height.value = 440.dp }
      composeRule.onNodeWithContentDescription(nativeString("Details")).performClick()
      readerHeaderControl("Jump to latest").assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Close")).performClick()
    }
  }

  @Test
  fun expandingTheOnlyLoadedUserPromptOffersJumpWithoutPriorScrolling() {
    val head = "The original user prompt starts here."
    val tail = "The original user prompt ends here."
    val prompt = (listOf(head) + List(40) { "Original user paragraph ${it + 1}." } + tail).joinToString("\n\n")
    withReaderHistory(assistantCount = 0, userText = prompt) { model ->
      val transcript = readerTranscript()
      val viewport = transcript.getUnclippedBoundsInRoot()
      val range = transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
      assertEquals("The unchanged loaded prompt starts at the live edge", 0f, range.value(), 0f)
      readerHeaderControl("Jump to latest").assertDoesNotExist()
      val viewAll = composeRule.onNode(hasText(nativeString("View all")) and hasClickAction())
      val button = viewAll.assertIsDisplayed().assertIsEnabled().getUnclippedBoundsInRoot()
      assertTrue(
        "View all must already be wholly visible without any preparatory scroll",
        button.left >= viewport.left && button.right <= viewport.right && button.top >= viewport.top && button.bottom <= viewport.bottom,
      )

      // The disclosure is the first reader action; a preceding drag would hide this premise.
      viewAll.performClick()
      composeRule.waitForIdle()
      assertEquals(1, model.chatMessages.value.size)
      assertEquals(
        prompt,
        model.chatMessages.value
          .single()
          .content
          .mapNotNull { it.text }
          .joinToString("\n"),
      )
      assertEquals(0, model.pendingRunCount.value)
      assertTrue(model.chatStreamingAssistant.value?.text == null)
      val beginning = readerMarkerBounds(head, speaker = "You")
      val ending = readerMarkerBounds(tail, speaker = "You")
      assertTrue(
        "Actual disclosure must reveal the first prompt glyphs",
        beginning.left >= viewport.left && beginning.right <= viewport.right && beginning.top >= viewport.top && beginning.bottom <= viewport.bottom,
      )
      assertTrue("The expanded prompt's ending must now be below the viewport", ending.top > viewport.bottom)
      assertTrue(
        "BringIntoView must actually move the transcript away from latest",
        transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f,
      )
      assertReaderHeaderControl("Jump to latest")
      readerHeaderControl("Jump to latest").performClick()
      composeRule.waitForIdle()
      val restoredEnding = readerMarkerBounds(tail, speaker = "You")
      assertTrue(
        "The actual header Jump callback must reveal the prompt's ending",
        restoredEnding.left >= viewport.left && restoredEnding.right <= viewport.right && restoredEnding.top >= viewport.top && restoredEnding.bottom <= viewport.bottom,
      )
      assertEquals(0f, transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value(), 0f)
      readerHeaderControl("Jump to latest").assertDoesNotExist()
      assertEquals("Disclosure and Jump preserve the transcript viewport", viewport, transcript.getUnclippedBoundsInRoot())
    }
  }

  @Test
  fun tallLatestRowOffersJumpWhenItsTailIsBelowTheViewport() {
    val head = "Latest reply starts here."
    val tail = "Latest reply ends here."
    val reply = (listOf(head) + List(40) { "Reader paragraph ${it + 1}." } + tail).joinToString("\n\n")
    withReaderHistory(assistantCount = 1, assistantText = { reply }) {
      val transcript = readerTranscript()
      val viewport = transcript.getUnclippedBoundsInRoot()
      val root = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
      assertTrue(
        "Fixture precondition: the transcript viewport must be fully visible: $viewport within $root",
        viewport.left >= root.left && viewport.right <= root.right && viewport.top >= root.top && viewport.bottom <= root.bottom,
      )
      val replyNode = composeRule.onNode(hasContentDescription(nativeString("OpenClaw")) and hasText(tail))
      val atLatest = replyNode.getUnclippedBoundsInRoot()
      assertTrue(
        "Fixture precondition: one actual latest row must exceed the viewport: $atLatest versus $viewport",
        atLatest.bottom - atLatest.top > viewport.bottom - viewport.top,
      )
      val beginning = readerMarkerBounds(head)
      assertTrue(
        "Fixture precondition: the tall reply's beginning must be above the viewport at latest: $beginning versus $viewport",
        beginning.bottom < viewport.top,
      )

      fun assertTailVisible() {
        val ending = readerMarkerBounds(tail)
        assertTrue(
          "The actual ending glyphs must be fully inside the transcript: $ending within $viewport",
          ending.left >= viewport.left && ending.right <= viewport.right && ending.top >= viewport.top && ending.bottom <= viewport.bottom,
        )
      }
      assertTailVisible()
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()

      transcript.performTouchInput { swipeDown(startY = height * 0.25f, endY = height * 0.75f, durationMillis = 1_000) }
      composeRule.waitForIdle()
      val whileReading = replyNode.getUnclippedBoundsInRoot()
      val hiddenEnding = readerMarkerBounds(tail)
      assertTrue(
        "Fixture precondition: the same latest row must still intersect the viewport: $whileReading versus $viewport",
        whileReading.top < viewport.bottom && whileReading.bottom > viewport.top,
      )
      assertTrue(
        "Fixture precondition: the ending must now be below the viewport: $hiddenEnding versus $viewport",
        hiddenEnding.top > viewport.bottom,
      )
      assertReaderHeaderControl("Jump to latest")
      readerHeaderControl("Jump to latest").performClick()
      composeRule.waitForIdle()
      assertTailVisible()
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()
      assertEquals("Reading and Jump keep the same transcript viewport", viewport, transcript.getUnclippedBoundsInRoot())
    }
  }

  private fun selectReaderGateway() {
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"))
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
  }

  @Test
  fun blankReplyClearsWhileFollowingAndExpiresWhileReading() {
    selectReaderGateway()
    val run = "reader-run"
    val tail = "End of the preview."
    val reply = List(24) { "Paragraph $it." }.plus(tail).joinToString("\n\n")
    withReaderHistory(assistantCount = 1, inFlightRunId = run) { model ->
      fun snapshot(
        seq: Int,
        text: String,
      ) {
        composeRule.runOnIdle { controller.handleGatewayEvent("chat", chatDeltaPayload(model.chatSessionKey.value, run, seq, text, text)) }
      }
      val preview = composeRule.onNodeWithText(tail, useUnmergedTree = true)
      snapshot(1, reply)
      preview.assertIsDisplayed()
      snapshot(2, "")
      preview.assertDoesNotExist()
      snapshot(3, reply)
      preview.assertIsDisplayed()
      readerTranscript().performTouchInput { swipeDown(startY = height * 0.25f, endY = height * 0.75f, durationMillis = 1_000) }
      assertReaderHeaderControl("Jump to latest")
      snapshot(4, "")
      preview.assertExists()
      composeRule.mainClock.advanceTimeBy(2_100)
      preview.assertDoesNotExist()
    }
  }

  @Test
  fun finishedReplyKeepsThePlaceYouRead() = checkFinishedReply(firstSavedDraw = true)

  @Test
  fun unrestorableSavedReplyDoesNotBlockWindowDrawingWithAnEmptyTranscript() = checkFinishedReply(truncated = true, singleParagraph = true, emptyViewport = true)

  @Test
  fun savedPreviewKeepsYourPlaceWhenAnotherParagraphStartsWithTheSameLetter() = checkFinishedReply(truncated = true)

  @Test
  fun savedPreviewKeepsYourPlaceWhenItCutsOffTheSameParagraph() = checkFinishedReply(truncated = true, singleParagraph = true)

  @Test
  fun savedPreviewKeepsTheSecondCopyEvenAfterASimilarParagraph() = checkFinishedReply(truncated = true, repeated = true)

  @Test
  fun finishedReplyKeepsYourPlaceWhileAnotherRunContinues() = checkFinishedReply(otherRun = "other-device")

  @Test
  fun finishedReplyKeepsYourPlaceWhileAnotherLocalReplyAlsoFinishes() = checkFinishedReply(send = LocalSend.FinishOther)

  @Test
  fun finishedReplyKeepsYourPlaceWhileAnotherLocalReplyStreams() = checkFinishedReply(send = LocalSend.StreamAfterFinish)

  @Test
  fun blankReplyKeepsYourPlaceWhenAnotherLocalReplyStreamsBeforeCompletion() = checkFinishedReply(send = LocalSend.StreamBeforeFinish)

  @Test
  fun jumpToLatestShowsTheOtherReplyWhileHistoryIsPending() = checkFinishedReply(send = LocalSend.JumpAfterFinish)

  @Test
  fun jumpToLatestShowsTheOtherReplyBeforeCompletion() = checkFinishedReply(send = LocalSend.JumpBeforeFinish)

  @Test
  fun anotherStreamDoesNotRestartTheBlankReplyTimeout() = checkFinishedReply(send = LocalSend.NoFinish)

  @Test
  fun blankReplyKeepsYourPlaceWhenTheSendAcknowledgementChangesItsRunId() = checkFinishedReply(send = LocalSend.Acknowledge)

  @Test
  fun finishedReplyKeepsYourPlaceWhenANewerMessageArrivesWithIt() = checkFinishedReply(newerParagraphs = 10)

  @Test
  fun finishedReplyKeepsYourPlaceWhenANewerMessageFillsTheScreen() = checkFinishedReply(newerParagraphs = 40)

  private enum class LocalSend { Acknowledge, FinishOther, StreamBeforeFinish, StreamAfterFinish, JumpBeforeFinish, JumpAfterFinish, NoFinish }

  private fun checkFinishedReply(
    truncated: Boolean = false,
    singleParagraph: Boolean = false,
    repeated: Boolean = false,
    otherRun: String? = null,
    newerParagraphs: Int = 0,
    send: LocalSend? = null,
    firstSavedDraw: Boolean = false,
    emptyViewport: Boolean = false,
  ) {
    selectReaderGateway()
    val rekey = send == LocalSend.Acknowledge
    val overlap = send != null && !rekey
    val streaming = overlap && send != LocalSend.FinishOther
    val run = "reader-run"
    val liveId = if (rekey) "local-reader" else run
    val secondRun = "second-local"
    val acknowledgement = CompletableDeferred<String>()
    val viewportHeight = mutableStateOf(640.dp)
    val count =
      when {
        emptyViewport -> 600
        repeated -> 134
        singleParagraph -> 80
        else -> 40
      }
    val sentences = List(count) { "Reader sentence ${it + 1}." }
    val continuous = singleParagraph || repeated
    val separator = if (continuous) " " else "\n\n"
    val paragraph = sentences.joinToString(separator)
    val reply =
      if (repeated) {
        val similar = paragraph.replace(". ${sentences.last()}", "? ${sentences.last()}")
        "$similar\n\n$paragraph\n\n$paragraph"
      } else {
        paragraph
      }
    val tail = if (truncated && !repeated) separator + "More detail about the backup. ".repeat(285) else ""
    val live = reply + tail
    val introduction = if (truncated && !continuous) "Read this overview first.\n\n" else ""
    val answer = "$introduction$live\n\nThe final paragraph."
    val preview = if (truncated) answer.take(8_000) + "\n...(truncated)..." else answer
    val newerReply = List(newerParagraphs) { "Follow-up paragraph ${it + 1}." }
    val finished = AtomicBoolean()
    val omitSavedReply = AtomicBoolean()
    val releaseHistory = CompletableDeferred<Unit>()

    fun message(
      id: String,
      text: String,
    ) = buildJsonObject {
      put("role", JsonPrimitive("assistant"))
      put("runId", JsonPrimitive(id))
      put("timestamp", JsonPrimitive(if (id == run) 1_783_555_320_000L else 1_783_555_321_000L))
      put("content", JsonPrimitive(text))
      if (id == run && truncated) {
        putJsonObject("__openclaw") {
          put("id", JsonPrimitive("saved-reply"))
          put("truncated", JsonPrimitive(true))
        }
      }
    }
    withReaderHistory(
      assistantCount = 12,
      viewportHeight = { viewportHeight.value },
      inFlightRunId = run.takeUnless { rekey },
      sendReply = acknowledgement,
      historyReply = { history ->
        if (!finished.get()) {
          history
        } else {
          releaseHistory.await()
          val messages =
            buildJsonArray {
              history.getValue("messages").jsonArray.forEach { add(it) }
              if (!omitSavedReply.get()) add(message(run, preview))
              if (newerReply.isNotEmpty()) add(message("later-run", newerReply.joinToString("\n\n")))
            }
          JsonObject(history - "inFlightRun" + ("messages" to messages))
        }
      },
    ) { model ->
      val session = model.chatSessionKey.value
      if (overlap || rekey) {
        val local = if (overlap) secondRun else liveId
        val owner = model.captureChatShareOwner()
        assertTrue("The send targets the selected chat", controller.isCurrentComposerOwner(owner))
        if (overlap) acknowledgement.complete("""{"runId":"$secondRun","status":"started"}""")
        val sent =
          model.viewModelScope.async(Dispatchers.IO) {
            controller.sendMessageAwaitAcceptance("Follow up", "off", emptyList(), owner, idempotencyKey = local)
          }
        composeRule.waitUntil(timeoutMillis = 5_000) {
          composeRule.runOnIdle {
            if (sent.isCompleted) assertTrue("Send admitted", runBlocking { sent.await() })
            model.pendingRunCount.value == (if (overlap) 2 else 1) && (!overlap || sent.isCompleted)
          }
        }
      }
      composeRule.runOnIdle { controller.handleGatewayEvent("chat", chatDeltaPayload(session, liveId, 1, reply, reply)) }
      val copy = if (repeated) 2 else 0
      composeRule.onAllNodesWithText(sentences.last(), substring = continuous, useUnmergedTree = true)[copy].assertIsDisplayed()
      readerTranscript().performTouchInput { swipeDown(startY = height * 0.25f, endY = height * 0.75f, durationMillis = 1_000) }
      composeRule.waitForIdle()
      val marker = sentences[count - if (continuous) 25 else 13]

      fun passage() = readerMarkerBounds(marker, substring = continuous, occurrence = copy)

      val reading = passage()
      val liveMarker = if (firstSavedDraw) composeRule.onNodeWithText(marker, useUnmergedTree = true).fetchSemanticsNode() else null
      val readerClock = composeRule.mainClock
      val originalAutoAdvance = readerClock.autoAdvance
      val retainedTranscript = if (emptyViewport) readerTranscript().fetchSemanticsNode() else null
      val windowRoot = retainedTranscript?.let { checkNotNull(it.root) as ViewRootForTest }

      fun streamOtherReply() {
        composeRule.runOnIdle { controller.handleGatewayEvent("chat", chatDeltaPayload(session, secondRun, 1, null, "Another reply.")) }
        composeRule.waitForIdle()
        assertEquals("The newer stream must not displace the reader", reading, passage())
      }

      fun jumpToOtherReply() {
        readerHeaderControl("Jump to latest").performClick()
        composeRule.onNodeWithText("Another reply.", useUnmergedTree = true).assertIsDisplayed()
      }

      val viewport = readerTranscript().getUnclippedBoundsInRoot()
      assertTrue("The selected sentence must be visible", reading.top >= viewport.top && reading.bottom <= viewport.bottom)
      if (emptyViewport) {
        val paragraphNode = composeRule.onNodeWithText(marker, substring = true, useUnmergedTree = true)
        val layouts = mutableListOf<TextLayoutResult>()
        paragraphNode.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
        val cutoffBottom =
          layouts
            .single()
            .getBoundingBox(7_999)
            .translate(paragraphNode.fetchSemanticsNode().positionInRoot)
            .bottom
        val viewportTop = readerTranscript().fetchSemanticsNode().boundsInRoot.top
        assertTrue("The saved cutoff must be above every visible reading glyph", cutoffBottom < viewportTop)
        println("READER_CUTOFF bottomPx=$cutoffBottom viewportTopPx=$viewportTop")
      }
      assertReaderHeaderControl("Jump to latest")
      try {
        if (otherRun != null) {
          composeRule.runOnIdle {
            controller.handleGatewayEvent(
              "sessions.changed",
              """{"session":{"key":"$session","agentId":"main","hasActiveRun":true,"activeRunIds":["$run","$otherRun"]}}""",
            )
          }
        }
        val blankSequence = if (tail.isEmpty()) 2 else 3
        if (tail.isNotEmpty()) {
          composeRule.runOnIdle { controller.handleGatewayEvent("chat", chatDeltaPayload(session, run, 2, tail, live)) }
          assertEquals("Keep the passage as the live reply grows", reading, passage())
        }
        composeRule.runOnIdle { controller.handleGatewayEvent("chat", chatDeltaPayload(session, liveId, blankSequence, "", "")) }
        composeRule.waitForIdle()
        assertEquals("A blank snapshot must not displace the reader", reading, passage())
        if (rekey) {
          acknowledgement.complete("""{"runId":"$run","status":"started"}""")
          composeRule.waitUntil(timeoutMillis = 5_000) {
            val owner = composeRule.runOnIdle { model.chatStreamingAssistant.value?.owner }
            owner?.runId == run
          }
          composeRule.waitForIdle()
          assertEquals("The acknowledged run still owns the same reply", reading, passage())
        }
        if (send == LocalSend.NoFinish) {
          composeRule.mainClock.advanceTimeBy(1_200)
          streamOtherReply()
          composeRule.mainClock.advanceTimeBy(900)
          composeRule.waitForIdle()
          composeRule.onNodeWithText(marker, useUnmergedTree = true).assertDoesNotExist()
          jumpToOtherReply()
          return@withReaderHistory
        }
        if (send == LocalSend.StreamBeforeFinish || send == LocalSend.JumpBeforeFinish) streamOtherReply()
        if (send == LocalSend.JumpBeforeFinish) return@withReaderHistory jumpToOtherReply()
        composeRule.runOnIdle {
          finished.set(true)
          controller.handleGatewayEvent("chat", chatTerminalPayload(session, run, blankSequence + 1, assistantText = answer))
          if (send == LocalSend.FinishOther) controller.handleGatewayEvent("chat", chatTerminalPayload(session, secondRun, 1, assistantText = "Another reply."))
        }
        composeRule.waitUntil { composeRule.runOnIdle { model.pendingRunCount.value == if (streaming) 1 else 0 } }
        assertEquals(if (streaming) secondRun else otherRun, model.chatSelectedActiveRunPresentation.value.runId)
        if (send == LocalSend.StreamAfterFinish || send == LocalSend.JumpAfterFinish) streamOtherReply()
        if (send == LocalSend.JumpAfterFinish) return@withReaderHistory jumpToOtherReply()
        composeRule.mainClock.advanceTimeBy(3_000)
        assertEquals("Keep the selected passage while waiting for history", reading, passage())
        if (firstSavedDraw || emptyViewport) composeRule.mainClock.autoAdvance = false
        if (emptyViewport) {
          assertFalse("The saved preview must omit the selected live passage", preview.contains(marker))
          composeRule.runOnUiThread {
            viewportHeight.value = 152.dp
            Snapshot.sendApplyNotifications()
          }
          composeRule.mainClock.advanceTimeBy(0, ignoreFrameDuration = true)
          composeRule.mainClock.advanceTimeByFrame()
          val compactComposerHeight =
            composeRule.runOnUiThread {
              val root = checkNotNull(windowRoot)
              root.measureAndLayoutForTest()
              root.semanticsOwner
                .getAllSemanticsNodes(mergingEnabled = false)
                .single { it.config.getOrNull(SemanticsProperties.TestTag) == "chat-composer-surface" }
                .size.height
            }
          assertTrue("The compact composer must have positive measured height", compactComposerHeight > 0)
          composeRule.runOnUiThread {
            viewportHeight.value = with(renderedDensity) { compactComposerHeight.toDp() }
            Snapshot.sendApplyNotifications()
          }
          composeRule.mainClock.advanceTimeBy(0, ignoreFrameDuration = true)
          composeRule.mainClock.advanceTimeByFrame()
          val emptyHeight =
            composeRule.runOnUiThread {
              val root = checkNotNull(windowRoot)
              root.measureAndLayoutForTest()
              readerWindowGeometry(root, checkNotNull(retainedTranscript))
            }
          assertEquals("The transcript must really have zero height before history completes", 0, emptyHeight)
        }
      } finally {
        releaseHistory.complete(Unit)
      }
      try {
        composeRule.waitUntil(timeoutMillis = 5_000) {
          shadowOf(Looper.getMainLooper()).idle()
          model.chatMessages.value.any { it.role == "assistant" && it.runId == run }
        }
        if (liveMarker != null) {
          val drawn = firstSavedReaderDraw(liveMarker, marker)
          assertEquals("The first saved-content draw must preserve the reading glyph", reading.top.value, drawn.top.value, 1f / composeRule.density.density)
        }
        if (windowRoot != null) {
          for (height in 0..1) {
            if (height == 1) {
              val currentHostHeight =
                composeRule.runOnUiThread {
                  windowRoot.semanticsOwner
                    .getAllSemanticsNodes(mergingEnabled = false)
                    .single { it.config.getOrNull(SemanticsProperties.TestTag) == "chat-viewport" }
                    .size.height
                }
              composeRule.runOnUiThread {
                viewportHeight.value = with(renderedDensity) { (currentHostHeight + 1).toDp() }
                Snapshot.sendApplyNotifications()
              }
              composeRule.mainClock.advanceTimeBy(0, ignoreFrameDuration = true)
              composeRule.mainClock.advanceTimeByFrame()
              val measuredHeight =
                composeRule.runOnUiThread {
                  windowRoot.measureAndLayoutForTest()
                  readerWindowGeometry(windowRoot, checkNotNull(retainedTranscript))
                }
              assertEquals("The restored sliver must be exactly one physical pixel", 1, measuredHeight)
            }
            val painted = drawUnreadableReaderWindow(windowRoot, checkNotNull(retainedTranscript), height)
            assertTrue("An unrestorable bookmark must not block window drawing at ${height}px transcript height", painted)
          }
          val savedMessageId =
            model.chatMessages.value
              .single { it.runId == run }
              .id
          val readerOwner = model.captureChatShareOwner()
          assertTrue("The initialized reader must retain its current owner", controller.isCurrentComposerOwner(readerOwner))
          omitSavedReply.set(true)
          composeRule.runOnUiThread { controller.refresh(retryModelDiscovery = false) }
          composeRule.waitUntil(timeoutMillis = 5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.chatHistoryLoading.value && model.chatMessages.value.none { it.runId == run }
          }
          val remaining = model.chatMessages.value
          assertEquals("History refresh must keep the same reader session", session, model.chatSessionKey.value)
          assertEquals("History refresh must preserve the reader owner", readerOwner, model.captureChatShareOwner())
          assertTrue("History refresh must not retire the reader owner", controller.isCurrentComposerOwner(readerOwner))
          assertEquals("Only the saved reply must leave the logical history", 13, remaining.size)
          assertTrue("The remaining history must contain only text", remaining.all { message -> message.content.isNotEmpty() && message.content.all { it.type == "text" } })
          assertFalse("The saved destination must really be absent, not merely uncomposed", remaining.any { it.id == savedMessageId || it.runId == run })
          assertTrue(
            "Removing the saved destination must not block window drawing at 1px transcript height",
            drawUnreadableReaderWindow(windowRoot, checkNotNull(retainedTranscript), 1),
          )
          omitSavedReply.set(false)
          composeRule.runOnUiThread { controller.refresh(retryModelDiscovery = false) }
          composeRule.waitUntil(timeoutMillis = 5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.chatHistoryLoading.value && model.chatMessages.value.any { it.runId == run && it.entryId == "saved-reply" }
          }
        }
      } finally {
        try {
          onReaderCleanupThread {
            if (emptyViewport) viewportHeight.value = 640.dp
            Snapshot.sendApplyNotifications()
          }
        } finally {
          readerClock.autoAdvance = originalAutoAdvance
        }
      }
      composeRule.waitForIdle()
      if (!emptyViewport) assertEquals("Keep the same passage in the saved answer", reading.top.value, passage().top.value, 1f / composeRule.density.density)
      if (!emptyViewport || composeRule.onAllNodesWithContentDescription(nativeString("Jump to latest")).fetchSemanticsNodes().isNotEmpty()) {
        readerHeaderControl("Jump to latest").performClick()
      }
      val end =
        when {
          streaming -> "Another reply."
          truncated -> "...(truncated)..."
          else -> newerReply.lastOrNull() ?: "The final paragraph."
        }
      composeRule.onNodeWithText(end, substring = truncated, useUnmergedTree = true).assertIsDisplayed()
      readerHeaderControl("Jump to latest").assertDoesNotExist()
      if (emptyViewport) {
        val editor = composerEditor().assertIsDisplayed().assertIsEnabled()
        editor.performTextInput("Still editable")
        editor.assertTextEquals("Still editable")
        val recoveryOwner = model.captureChatShareOwner()
        assertTrue("The recovery send targets the selected chat", controller.isCurrentComposerOwner(recoveryOwner))
        acknowledgement.complete("""{"runId":"restored-reader-run","status":"started"}""")
        composeRule
          .onNodeWithContentDescription(nativeString("Send"))
          .assertIsDisplayed()
          .assertIsEnabled()
          .performClick()
        composeRule.waitUntil(timeoutMillis = 5_000) {
          composeRule.runOnIdle {
            controller.isCurrentComposerOwner(recoveryOwner) && model.chatSelectedActiveRunPresentation.value.runId == "restored-reader-run"
          }
        }
        composeRule.runOnIdle {
          controller.handleGatewayEvent("chat", chatDeltaPayload(session, "restored-reader-run", 1, "Reply after restoring the window.", "Reply after restoring the window."))
        }
        composeRule.onNodeWithText("Reply after restoring the window.", useUnmergedTree = true).assertIsDisplayed()
        val afterReply = composerEditor().assertIsDisplayed().assertIsEnabled()
        afterReply.performTextInput("Still editable after reply")
        afterReply.assertTextEquals("Still editable after reply")
      }
    }
  }

  @Test
  fun growingViewportHidesJumpWhenTheSameLoadedHistoryFits() {
    val assistantCount = 6
    val viewportHeight = mutableStateOf(400.dp)
    withReaderHistory(assistantCount = assistantCount, viewportHeight = { viewportHeight.value }) {
      val transcript = readerTranscript()
      val before = transcript.getUnclippedBoundsInRoot()
      transcript.performTouchInput { swipeDown() }
      composeRule.waitForIdle()
      assertTrue(
        "The smaller viewport must hide newer replies",
        transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f,
      )
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertIsDisplayed()

      composeRule.runOnIdle { viewportHeight.value = 720.dp }
      composeRule.waitForIdle()

      val after = transcript.getUnclippedBoundsInRoot()
      assertTrue("Resizing grows the actual transcript viewport", after.bottom - after.top > before.bottom - before.top)
      assertReaderMessageVisible("You", "Reader prompt")
      for (index in 1..assistantCount) {
        assertReaderMessageVisible("OpenClaw", "Reader answer $index")
      }
      val range = transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
      assertEquals("The resized transcript reaches its latest edge", 0f, range.value(), 0f)
      assertEquals("The same complete history fits after resizing", 0f, range.maxValue(), 0f)
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()
    }
  }

  @Test
  @Config(qualifiers = "w1000dp-h800dp-mdpi")
  @SuppressLint("RestrictedApi")
  fun chatActionsNativeWindowStaysInTheAnchorFoldPane() {
    val fold = testFold(Rect(490, 0, 510, 800))
    WindowInfoTracker.overrideDecorator(
      object : WindowInfoTrackerDecorator {
        override fun decorate(tracker: WindowInfoTracker): WindowInfoTracker =
          object : WindowInfoTracker by tracker {
            override fun windowLayoutInfo(activity: Activity): Flow<WindowLayoutInfo> =
              flow {
                emit(WindowLayoutInfo(listOf(fold)))
                awaitCancellation()
              }
          }
      },
    )
    try {
      showChat(viewportWidth = 490.dp, viewportHeight = { 640.dp })
      composeRule.runOnIdle {
        val published = runBlocking { WindowInfoTracker.getOrCreate(chatActivity).windowLayoutInfo(chatActivity).first() }
        assertEquals(listOf(fold), published.displayFeatures)
      }
      readerHeaderControl("Chat actions").performClick()
      composeRule.onNode(hasText(nativeString("Refresh chat")) and hasClickAction()).assertIsDisplayed()
      composeRule.runOnIdle {
        val roots = WindowInspector.getGlobalWindowViews().filter { it.isAttachedToWindow }
        val popup =
          roots.single { (it.layoutParams as? WindowManager.LayoutParams)?.type == WindowManager.LayoutParams.TYPE_APPLICATION_SUB_PANEL }
        val activityRoot = chatActivity.window.decorView
        assertTrue("The menu must have a separate native owner", popup !== activityRoot)
        assertTrue("Native popup geometry must be nonzero", popup.width > 0 && popup.height > 0)
        val activityScreen = IntArray(2).also(activityRoot::getLocationOnScreen)
        val activityWindow = IntArray(2).also(activityRoot::getLocationInWindow)
        val popupScreen = IntArray(2).also(popup::getLocationOnScreen)
        val bounds = Rect(popupScreen[0], popupScreen[1], popupScreen[0] + popup.width, popupScreen[1] + popup.height)
        val params = popup.layoutParams as WindowManager.LayoutParams
        val originX = activityScreen[0] - activityWindow[0]
        println("Native menu bounds=$bounds requested=(${params.x},${params.y},${params.width},${params.height}) activityOriginX=$originX fold=${fold.bounds}")
        assertEquals("The fixture must model the native sub-panel's horizontal placement", originX + params.x, bounds.left)
        assertTrue(
          "Actual Chat actions native window $bounds must stay left of the Activity fold at ${originX + fold.bounds.left}",
          bounds.left >= originX && bounds.right <= originX + fold.bounds.left,
        )
      }
    } finally {
      WindowInfoTracker.reset()
    }
  }

  @Test
  fun readerHeaderKeepsSidebarJumpAndActionsReachableAtLargeFont() {
    var sidebarRequests = 0
    withReaderHistory(
      assistantCount = 24,
      viewportWidth = 320.dp,
      fontScale = { 2f },
      onOpenSidebar = { sidebarRequests += 1 },
    ) {
      val transcript = readerTranscript()
      val before = transcript.getUnclippedBoundsInRoot()
      transcript.performTouchInput { swipeDown() }
      composeRule.waitForIdle()
      assertTrue(
        "Manual reading must move above the latest reply",
        transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f,
      )
      val controls = listOf("Show Sidebar", "Jump to latest", "Chat actions").map(::assertReaderHeaderControl)
      val sidebar = controls.first()
      controls.drop(1).forEach { bounds ->
        assertEquals(
          "Header actions stay on the sidebar's row",
          (sidebar.top.value + sidebar.bottom.value) / 2,
          (bounds.top.value + bounds.bottom.value) / 2,
          1f,
        )
      }
      controls.zipWithNext().forEach { (left, right) ->
        assertTrue("Header touch targets stay disjoint: $left and $right", left.right <= right.left)
      }

      readerHeaderControl("Show Sidebar").performClick()
      composeRule.runOnIdle { assertEquals("The sidebar action remains reachable", 1, sidebarRequests) }
      readerHeaderControl("Jump to latest").performClick()
      composeRule.waitForIdle()
      assertReaderMessageVisible("OpenClaw", "Reader answer 24")
      composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()
      assertEquals("Changing header actions keeps the same transcript viewport", before, transcript.getUnclippedBoundsInRoot())

      readerHeaderControl("Chat actions").performClick()
      composeRule
        .onNode(hasText(nativeString("Refresh chat")) and hasClickAction())
        .assertIsDisplayed()
        .assertIsEnabled()
        .performClick()
      composeRule.waitForIdle()
      composeRule.onNode(isPopup()).assertDoesNotExist()
    }
  }

  @Test
  fun nearFittingHistoryRetiresJumpAfterRepeatedViewportChanges() {
    val assistantCount = 6
    val viewportHeight = mutableStateOf(720.dp)
    withReaderHistory(assistantCount = assistantCount, viewportHeight = { viewportHeight.value }) {
      val transcript = readerTranscript()
      val contentSpan = assertReaderHistoryFits(assistantCount)
      val initialMessages = controller.messages.value
      val initialRoot = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
      val initialViewport = transcript.getUnclippedBoundsInRoot()
      val chrome = (initialRoot.bottom - initialRoot.top) - (initialViewport.bottom - initialViewport.top)
      val targetHeight = chrome + contentSpan + 24.dp
      assertTrue(
        "The measured near-fit target must leave room for a smaller starting viewport: $targetHeight",
        targetHeight - 96.dp > chrome && targetHeight < initialRoot.bottom - initialRoot.top,
      )

      repeat(2) { cycle ->
        composeRule.runOnIdle { viewportHeight.value = targetHeight - 96.dp }
        composeRule.waitForIdle()
        val beforeRange = transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
        assertTrue("Cycle $cycle starts with actual overflow", beforeRange.maxValue() > 0f)
        val beforeSwipe = beforeRange.value()
        transcript.performTouchInput { swipeDown() }
        composeRule.waitForIdle()
        val afterSwipe = transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()
        assertTrue(
          "Cycle $cycle gesture must move away from latest: $beforeSwipe to $afterSwipe",
          afterSwipe > beforeSwipe && afterSwipe > 0f,
        )
        composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertIsDisplayed()

        composeRule.runOnIdle { viewportHeight.value = targetHeight }
        composeRule.waitForIdle()
        val root = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
        val calibratedSpare = (root.bottom - root.top) - chrome - contentSpan
        assertTrue(
          "Cycle $cycle must reach the measured near-fit band: $calibratedSpare",
          calibratedSpare > 0.dp && calibratedSpare < 56.dp,
        )
        val measuredSpan = assertReaderHistoryFits(assistantCount)
        val viewport = transcript.getUnclippedBoundsInRoot()
        val actualSpare = (viewport.bottom - viewport.top) - measuredSpan
        assertTrue(
          "Cycle $cycle leaves positive space smaller than the former jump strip: $actualSpare",
          actualSpare > 0.dp && actualSpare < 56.dp,
        )
        assertEquals("Only the viewport changes during cycle $cycle", initialMessages, controller.messages.value)
      }
    }
  }

  @Test
  fun slashSuggestionsKeepEditorAndSendVisibleAndLastSuggestionReachable() {
    showChat()
    val editor = composerEditor()
    editor.performTextReplacement("/")
    editor.assertTextEquals("/")

    assertComposerControlsVisible(primaryAction = "Send")
    val sidebar = composeRule.onNodeWithContentDescription(nativeString("Show Sidebar")).assertIsDisplayed()
    val lastSuggestion = composeRule.onNodeWithText("/loop").performScrollTo().assertIsDisplayed()
    sidebar.assertIsDisplayed()
    assertComposerControlsVisible(primaryAction = "Send")
    lastSuggestion.performClick()
    editor.assertTextEquals("/loop ")
    assertComposerControlsVisible(primaryAction = "Send")
  }

  @Test
  @Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
  fun slashNameSuggestionsCloseWhenEditingArgumentsAndReturnForTheCommandToken() {
    val model = showChat(viewportHeight = { 800.dp })
    val owner = model.captureChatShareOwner()
    val editor = composerEditor()
    editor.performTextReplacement("/lo")
    composeRule.waitForIdle()
    val suggestion = composeRule.onNodeWithText("/loop")
    suggestion.assertIsDisplayed()
    suggestion.performClick()
    composeRule.waitForIdle()

    editor.assertTextEquals("/loop ")
    suggestion.assertDoesNotExist()
    val draft = "/loop 5m check the build"
    editor.performTextReplacement(draft)
    composeRule.waitForIdle()
    editor.assertTextEquals(draft)
    suggestion.assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("No commands found")).assertDoesNotExist()
    assertComposerControlsVisible(primaryAction = "Send")
    composeRule.runOnIdle {
      assertEquals(draft, model.chatComposerState.textDrafts[owner])
      assertFalse(owner in model.chatComposerState.sendStates.value)
    }

    editor.performTextReplacement("/lo")
    composeRule.waitForIdle()
    suggestion.assertIsDisplayed()
    editor.assertTextEquals("/lo")
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun compactDetailsSlashSelectionClosesAndCompletesTheSameEditorWithoutSending() {
    val height = mutableStateOf(720.dp)
    val requests = ConcurrentLinkedQueue<String>()
    withReaderHistory(
      assistantCount = 1,
      viewportWidth = 720.dp,
      viewportHeight = { height.value },
      useChatShell = true,
      onRequest = { requests.add(it) },
    ) { model ->
      val editor = composerEditor()
      editor.performClick().performTextReplacement("/")
      val editorId = editor.fetchSemanticsNode().id
      val owner = model.captureChatShareOwner()
      applyChatImeInsets()
      composeRule.runOnIdle { height.value = 360.dp }
      composeRule.onNodeWithContentDescription(nativeString("Details")).assertIsDisplayed().performClick()
      val suggestion = composeRule.onNodeWithText("/loop").performScrollTo()
      composeRule
        .onNode(
          SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange) and
            hasAnyDescendant(hasContentDescription(nativeString("Chat actions"))) and hasAnyDescendant(hasText("/loop")),
        ).performTouchInput { swipeUp() }
      suggestion.assertIsDisplayed().performClick()

      composeRule.onNodeWithText(nativeString("Details")).assertDoesNotExist()
      editor.assertIsDisplayed().assertIsEnabled().assertTextEquals("/loop ")
      assertEquals("Completion must retain the same editor", editorId, editor.fetchSemanticsNode().id)
      composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsDisplayed().assertIsEnabled()
      composeRule.runOnIdle {
        assertEquals("/loop ", model.chatComposerState.textDrafts[owner])
        assertFalse("Selecting a command must not send it", "chat.send" in requests)
        assertFalse("Selecting a command must not begin send admission", owner in model.chatComposerState.sendStates.value)
      }
    }
  }

  @Test
  fun activeRunKeepsNewTextSendableAndRestoresStopForAnEmptyDraft() {
    showChat()
    assertTrue("The fixture must have an active run", controller.pendingRunCount.value > 0)
    val editor = composerEditor()
    listOf("hello", "/help", "/unknown").forEach { input ->
      editor.performTextReplacement(input)
      editor.assertTextEquals(input)
      assertComposerControlsVisible(primaryAction = "Send")
      composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsEnabled()
      assertTrue("Typing must not end the active run", controller.pendingRunCount.value > 0)
    }
    editor.performTextReplacement("")
    assertComposerControlsVisible(primaryAction = "Stop")
    composeRule.onNodeWithContentDescription(nativeString("Send")).assertDoesNotExist()
  }

  @Test
  fun repeatSendTapDoesNotActivateReplacementStopOrTalk() {
    val permission = Manifest.permission.RECORD_AUDIO
    val permissionWasGranted = app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    shadowOf(app).grantPermissions(permission)
    val chatVisible = mutableStateOf(true)
    try {
      prefs.gatewayRegistry.upsert(
        GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
      )
      prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
      val viewModel = showChat(useChatShell = true, chatVisible = { chatVisible.value })
      val owner = viewModel.captureChatShareOwner()
      val sendJob = AtomicReference<Job?>(null)
      val aborts = ConcurrentLinkedQueue<JsonObject>()
      val setupMessage = "Configure a Realtime Talk provider on the Gateway"
      composeRule.runOnIdle {
        @Suppress("UNCHECKED_CAST")
        val readiness =
          NodeRuntime::class.java
            .getDeclaredField("_talkSetupReadiness")
            .apply { isAccessible = true }
            .get(runtime) as MutableStateFlow<GatewayTalkSetupReadiness>
        readiness.value =
          readiness.value.copy(
            realtimeTalk =
              GatewayTalkSetupState.NeedsSetup(
                GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.ConfigureProvider),
              ),
          )
      }

      fun finishRun(runId: String) {
        composeRule.runOnIdle {
          controller.handleGatewayEvent(
            "agent",
            """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"$runId","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
          )
        }
      }
      withChatSendRequests(onSendJob = sendJob::set, onAbort = { aborts.add(it) }) { sent ->
        composeRule.onNodeWithContentDescription(nativeString("Stop")).performClick()
        composeRule.waitUntil { aborts.isNotEmpty() }
        assertEquals("An existing run must be stoppable without a local Send", 1, aborts.size)
        assertEquals(JsonPrimitive("android-screenshot-active-run"), aborts.single()["runId"])
        finishRun("android-screenshot-active-run")
        aborts.clear()

        for (replacement in listOf("Stop", "Start Talk")) {
          composerEditor().performTextReplacement("Repeat tap before $replacement")
          val send =
            checkNotNull(
              composeRule
                .onNodeWithContentDescription(nativeString("Send"))
                .fetchSemanticsNode()
                .config[SemanticsActions.OnClick]
                .action,
            )
          var sentAt = 0L
          composeRule.runOnIdle {
            sentAt = SystemClock.uptimeMillis()
            assertTrue(send())
          }
          awaitChatSendSettlement(viewModel, owner, sendJob, sent)
          composerEditor().assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("")))
          val runId =
            sent
              .last()
              .getValue("idempotencyKey")
              .jsonPrimitive.content
          if (replacement == "Start Talk") finishRun(runId)
          val action = composeRule.onNodeWithContentDescription(nativeString(replacement)).assertIsDisplayed().assertIsEnabled()
          composeRule.runOnIdle {
            ShadowSystemClock.advanceBy(Duration.ofMillis(150))
            assertTrue("The repeat tap must occur inside the guard window", SystemClock.uptimeMillis() - sentAt < 700)
          }
          action.performClick()
          composeRule.runOnIdle {
            assertTrue("The repeat Send tap must not abort the run", aborts.isEmpty())
            assertEquals("The repeat Send tap must not start Talk setup", null, viewModel.pendingTalkSetupMessage.value)
            assertFalse(viewModel.talkModeEnabled.value)
          }
          composeRule.onNodeWithText(setupMessage).assertDoesNotExist()
          composeRule.runOnIdle { ShadowSystemClock.advanceBy(Duration.ofMillis(700)) }
          action.performClick()
          if (replacement == "Stop") {
            composeRule.waitUntil { aborts.isNotEmpty() }
            assertEquals("A deliberate Stop must abort exactly once", 1, aborts.size)
            assertEquals(JsonPrimitive(runId), aborts.single()["runId"])
            finishRun(runId)
            aborts.clear()
          } else {
            composeRule.onNodeWithText(setupMessage).assertIsDisplayed()
            assertFalse(viewModel.talkModeEnabled.value)
          }
        }
        assertEquals("Each draft must be sent once", 2, sent.size)
      }
    } finally {
      composeRule.runOnIdle { chatVisible.value = false }
      composeRule.waitForIdle()
      if (!permissionWasGranted) shadowOf(app).denyPermissions(permission)
    }
  }

  @Test
  fun physicalEnterPreservesTheDraftDuringTalkWithAnActiveRun() {
    assertPhysicalEnterDuringActiveRun(talkActive = true, expectedSends = 0)
  }

  @Test
  fun talkMicrophoneMuteStaysAccessibleAlongsideEndTalkAndStop() {
    val model = showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp }, talkActive = true)
    assertComposerControlsVisible(talkActive = true)
    captureComposerProof("talk-microphone-on")
    composeRule.onNodeWithContentDescription(nativeString("Mute microphone")).assertIsDisplayed().performClick()
    composeRule.runOnIdle { assertTrue(model.talkMicrophoneMuted.value) }
    composeRule
      .onNodeWithContentDescription(nativeString("Unmute microphone"))
      .assertIsDisplayed()
      .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Microphone muted")))
    composeRule.onNodeWithText(nativeString("Talk · Microphone muted")).assertIsDisplayed()
    assertComposerControlsVisible(talkActive = true)
    captureComposerProof("talk-microphone-muted")
    composeRule.onNodeWithContentDescription(nativeString("Unmute microphone")).performClick()
    composeRule.runOnIdle { assertFalse(model.talkMicrophoneMuted.value) }
    composeRule.onNodeWithContentDescription(nativeString("Mute microphone")).assertIsDisplayed()
  }

  @Test
  fun physicalEnterSendsTheDraftDuringANonTalkActiveRun() {
    assertPhysicalEnterDuringActiveRun(talkActive = false, expectedSends = 1)
  }

  @Test
  fun talkProviderFailureStaysDismissedAfterLeavingChatAndNewFailuresRemainVisible() {
    val chatVisible = mutableStateOf(true)
    val viewModel = showChat(useChatShell = true, chatVisible = { chatVisible.value })
    val message = "Realtime provider authentication failed. Check the provider credentials and try again."
    composeRule.runOnIdle {
      val getter = NodeRuntime::class.java.getDeclaredMethod("getTalkMode")
      getter.isAccessible = true
      val manager = getter.invoke(runtime) as TalkModeManager
      manager.stopAllCapture(failure = verbatimText(message))
    }
    composeRule.waitUntil {
      composeRule.onAllNodesWithText(message).fetchSemanticsNodes().isNotEmpty()
    }
    assertFalse(viewModel.talkModeEnabled.value)
    composeRule.mainClock.advanceTimeBy(6_000)
    composeRule.onNodeWithText(message).assertIsDisplayed()
    composeRule.onNodeWithText(nativeString("OK")).performClick()
    composeRule.onNodeWithText(message).assertDoesNotExist()
    // Navigation removes Chat from composition while the runtime retains its status.
    composeRule.runOnIdle { chatVisible.value = false }
    composeRule.waitForIdle()
    composeRule.runOnIdle { chatVisible.value = true }
    composeRule.onNodeWithText(message).assertDoesNotExist()
    composeRule.runOnIdle {
      val getter = NodeRuntime::class.java.getDeclaredMethod("getTalkMode")
      getter.isAccessible = true
      val manager = getter.invoke(runtime) as TalkModeManager
      manager.stopAllCapture(failure = verbatimText(message))
    }
    composeRule.waitUntil {
      composeRule.onAllNodesWithText(message).fetchSemanticsNodes().isNotEmpty()
    }
    composeRule.onNodeWithText(message).assertIsDisplayed()
  }

  @Test
  fun dismissingSetupDoesNotAcknowledgeAnUnseenTalkFailure() {
    val viewModel = showChat(useChatShell = true)
    val setup = "Configure a Realtime Talk provider on the Gateway"
    val failure = "Realtime provider authentication failed. Check the provider credentials and try again."
    composeRule.runOnIdle { viewModel.showTalkSetupMessage(verbatimText(setup)) }
    val setupDismiss =
      checkNotNull(
        composeRule
          .onNodeWithText(nativeString("OK"))
          .fetchSemanticsNode()
          .config[SemanticsActions.OnClick]
          .action,
      )

    // A failure may arrive after the setup dialog was drawn, but before its OK tap is handled.
    composeRule.runOnIdle {
      val getter = NodeRuntime::class.java.getDeclaredMethod("getTalkMode")
      getter.isAccessible = true
      val manager = getter.invoke(runtime) as TalkModeManager
      manager.stopAllCapture(failure = verbatimText(failure))
      assertTrue(setupDismiss())
    }
    composeRule.onNodeWithText(failure).assertIsDisplayed()
  }

  @Test
  fun missingTalkProviderShowsPersistentSetupMessageWithoutStartingCapture() {
    val permission = Manifest.permission.RECORD_AUDIO
    val permissionWasGranted = app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    shadowOf(app).grantPermissions(permission)
    try {
      val chatVisible = mutableStateOf(true)
      val viewModel = showChat(useChatShell = true, chatVisible = { chatVisible.value })
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
        )
        @Suppress("UNCHECKED_CAST")
        val readiness =
          NodeRuntime::class.java
            .getDeclaredField("_talkSetupReadiness")
            .apply { isAccessible = true }
            .get(runtime) as MutableStateFlow<GatewayTalkSetupReadiness>
        readiness.value =
          readiness.value.copy(
            realtimeTalk =
              GatewayTalkSetupState.NeedsSetup(
                GatewayTalkSetupIssue.Targeted(GatewayTalkSetupTargetIssue.ConfigureProvider),
              ),
          )
      }
      composeRule.onNodeWithContentDescription(nativeString("Start Talk")).performClick()
      composeRule.mainClock.advanceTimeBy(6_000)
      composeRule.onNodeWithText("Configure a Realtime Talk provider on the Gateway").assertIsDisplayed()
      assertFalse(viewModel.talkModeEnabled.value)
      composeRule.runOnIdle { chatVisible.value = false }
      composeRule.waitForIdle()
      composeRule.runOnIdle { chatVisible.value = true }
      composeRule.onNodeWithText("Configure a Realtime Talk provider on the Gateway").assertIsDisplayed()
      val secondGatewayId = "talk-setup-second-gateway"
      composeRule.runOnIdle {
        prefs.gatewayRegistry.upsert(
          GatewayRegistryEntry(
            stableId = secondGatewayId,
            kind = GatewayRegistryEntryKind.MANUAL,
            name = "Second gateway",
          ),
        )
        prefs.gatewayRegistry.setActive(secondGatewayId)
      }
      composeRule.waitUntil {
        viewModel.activeGatewayStableId.value == secondGatewayId && viewModel.pendingTalkSetupMessage.value == null
      }
      composeRule.onNodeWithText("Configure a Realtime Talk provider on the Gateway").assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Start Talk")).performClick()
      composeRule.onNodeWithText("Configure a Realtime Talk provider on the Gateway").assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("OK")).performClick()
      composeRule.onNodeWithText("Configure a Realtime Talk provider on the Gateway").assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Start Talk")).performClick()
      composeRule.onNodeWithText("Configure a Realtime Talk provider on the Gateway").assertIsDisplayed()
    } finally {
      if (!permissionWasGranted) shadowOf(app).denyPermissions(permission)
    }
  }

  @Test
  fun settledRunShowsSendForTextAndTalkBesideDictationForAnEmptyDraft() {
    showChat(viewportWidth = 320.dp)
    val dictation =
      composeRule.onNode(
        SemanticsMatcher("dictation control") { it.config.getOrNull(SemanticsActions.OnClick)?.label == nativeString("Dictation") },
      )
    dictation.assertIsNotEnabled()
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
      )
    }
    dictation.assertIsEnabled()
    assertComposerControlsVisible(primaryAction = "Start Talk")
    composeRule.onNodeWithContentDescription(nativeString("Start Talk")).assertIsDisplayed().assertHasClickAction()
    val editor = composerEditor()
    editor.performTextReplacement("A short status update")
    assertComposerControlsVisible(primaryAction = "Send")
    composeRule.onNodeWithContentDescription(nativeString("Start Talk")).assertDoesNotExist()
    editor.performTextReplacement("")
    assertComposerControlsVisible(primaryAction = "Start Talk")
    composeRule.onNodeWithContentDescription(nativeString("Send")).assertDoesNotExist()
  }

  @Test
  fun helperActivityStaysVisibleAfterTheParentFinishesAndClearsWhenItSettles() {
    val viewModel = showChat(viewportHeight = { 640.dp })
    val waiting = composeRule.onNodeWithText(nativeString("Waiting for subagents"))
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"swarm","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","hasActiveSubagentRun":true,"subagentRunState":"active"}}""",
      )
    }
    waiting.assertDoesNotExist()
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
      )
    }
    waiting.assertIsDisplayed()
    assertComposerControlsVisible(primaryAction = "Start Talk")
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"swarm","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","hasActiveRun":false,"activeRunIds":[],"hasActiveSubagentRun":false}}""",
      )
    }
    waiting.assertDoesNotExist()
    assertComposerControlsVisible(primaryAction = "Start Talk")
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"swarm","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","hasActiveSubagentRun":true,"subagentRunState":"active"}}""",
      )
    }
    waiting.assertIsDisplayed()
    val operatorSession = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
    val onDisconnected = ReflectionHelpers.getField<(String) -> Unit>(operatorSession, "onDisconnected")
    composeRule.runOnIdle { onDisconnected("Offline") }
    composeRule.runOnIdle {
      assertEquals(AndroidScreenshotFixture.mainSessionKey, viewModel.chatSessionKey.value)
      assertTrue(
        viewModel.chatSessions.value
          .single { it.key == AndroidScreenshotFixture.mainSessionKey }
          .hasActiveSubagentRun == true,
      )
      assertFalse(runtime.gatewayConnectionDisplay.value.isConnected)
    }
    waiting.assertDoesNotExist()
    composeRule.runOnIdle {
      ReflectionHelpers.callInstanceMethod<Unit>(runtime, "completeOperatorConnection")
      assertTrue(runtime.gatewayConnectionDisplay.value.isConnected)
      assertFalse(viewModel.chatHealthOk.value)
      assertEquals(AndroidScreenshotFixture.mainSessionKey, viewModel.chatSessionKey.value)
      assertTrue(
        viewModel.chatSessions.value
          .single { it.key == AndroidScreenshotFixture.mainSessionKey }
          .hasActiveSubagentRun == true,
      )
    }
    waiting.assertDoesNotExist()
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"swarm","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","hasActiveSubagentRun":true,"subagentRunState":"active"}}""",
      )
      controllerFlow<Boolean>("_healthOk").value = true
    }
    waiting.assertIsDisplayed()
  }

  @Test
  fun dictationShowsPlatformProgressAndCommitsOnlyTheFinalTranscript() {
    val permission = Manifest.permission.RECORD_AUDIO
    val permissionWasGranted = app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    val recognitionAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(app)
    shadowOf(app).grantPermissions(permission)
    ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
    val lifecycleOwner =
      object : LifecycleOwner {
        override val lifecycle = LifecycleRegistry(this).apply { currentState = Lifecycle.State.RESUMED }
      }

    fun mic(label: String) =
      composeRule.onNode(
        SemanticsMatcher("dictation control: $label") { node ->
          node.config.getOrNull(SemanticsActions.OnClick)?.label == nativeString(label)
        },
      )
    try {
      val viewModel = showChat(viewportWidth = 320.dp)
      composeRule.runOnIdle {
        viewModel.attachRuntimeUi(lifecycleOwner, app.permissionRequester)
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
        )
      }
      val editor = composerEditor()
      editor.performTextReplacement("Existing draft")
      mic("Dictation").performClick()
      composeRule.onNodeWithText(nativeString("Starting dictation…")).assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsNotEnabled()
      val recognizer = shadowOf(ShadowSpeechRecognizer.getLatestSpeechRecognizer())
      assertTrue(recognizer.lastRecognizerIntent.getBooleanExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false))
      composeRule.runOnIdle { recognizer.triggerOnReadyForSpeech(Bundle()) }
      composeRule.onNodeWithText(nativeString("Listening…")).assertIsDisplayed()
      composeRule.runOnIdle {
        recognizer.triggerOnPartialResults(
          Bundle().apply { putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf("a partial sentence")) },
        )
      }
      composeRule.onNodeWithText("a partial sentence").assertIsDisplayed()
      editor.assertTextEquals("Existing draft")
      composeRule.runOnIdle { recognizer.triggerOnEndOfSpeech() }
      composeRule.onNodeWithText(nativeString("Transcribing…")).assertIsDisplayed()
      mic("Cancel dictation").assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsNotEnabled()
      composeRule.runOnIdle {
        recognizer.triggerOnResults(
          Bundle().apply { putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf("a finished sentence")) },
        )
      }
      editor.assertTextEquals("Existing draft a finished sentence")
      composeRule.onNodeWithText(nativeString("Transcribing…")).assertDoesNotExist()
      composeRule.onNodeWithText("a partial sentence").assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsEnabled()
    } finally {
      ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(recognitionAvailable)
      if (!permissionWasGranted) shadowOf(app).denyPermissions(permission)
    }
  }

  @Test
  fun unavailableDictationOffersExplicitVoiceNoteRecoveryWithoutChangingTheDraft() {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = AndroidScreenshotFixture.gatewayId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "Test gateway",
      ),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val recognitionAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(app)
    ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(false)
    try {
      val viewModel = showChat(viewportWidth = 320.dp)
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
        )
      }
      val editor = composerEditor()
      editor.performTextReplacement("Existing draft")
      val dictation =
        composeRule.onNode(
          SemanticsMatcher("dictation control") { node ->
            node.config.getOrNull(SemanticsActions.OnClick)?.label == nativeString("Dictation")
          },
        )
      dictation.performClick()

      composeRule.onNodeWithText(nativeString("On-device speech recognition is unavailable.")).assertIsDisplayed()
      composeRule.onNodeWithText("Microphone permission is required to record a voice note.").assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Cancel voice note")).assertDoesNotExist()
      dictation.assertIsDisplayed()
      editor.assertTextEquals("Existing draft")

      val recovery = composeRule.onNodeWithText(nativeString("Record voice note")).assertIsDisplayed().assertHasClickAction()
      recovery.performClick()

      composeRule.onNodeWithText("Microphone permission is required to record a voice note.").assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("On-device speech recognition is unavailable.")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Record voice note")).assertDoesNotExist()
      editor.assertTextEquals("Existing draft")

      composeRule.runOnIdle { viewModel.forgetGateway(AndroidScreenshotFixture.gatewayId) }
      composeRule.waitUntil {
        viewModel.activeGatewayStableId.value == null &&
          prefs.gatewayRegistry.entries.value
            .isEmpty()
      }
      assertTrue("Forgetting the last gateway leaves Chat accessible", viewModel.onboardingCompleted.value)
      editor.performTextReplacement("Draft after forgetting")
      dictation.performClick()
      composeRule.onNodeWithText(nativeString("On-device speech recognition is unavailable.")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Record voice note")).assertDoesNotExist()
      dictation.performSemanticsAction(SemanticsActions.OnLongClick) { action -> action() }
      composeRule.onNodeWithText(nativeString("Record voice note")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Start Talk")).assertDoesNotExist()
      editor.assertTextEquals("Draft after forgetting")
    } finally {
      ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(recognitionAvailable)
    }
  }

  @Test
  fun narrowFrenchComposerKeepsAnEmptyDraftCompactWithTalkAndRunControls() {
    val fontScale = mutableStateOf(1.3f)
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("fr"))
    showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp }, fontScale = { fontScale.value }, talkActive = true)
    val editor = composerEditor()
    val failures = mutableListOf<String>()
    val measurements = mutableListOf<String>()

    listOf(1.3f, 1.5f, 2f).forEach { scale ->
      composeRule.runOnIdle { fontScale.value = scale }
      editor.performTextReplacement("")
      composeRule.onNodeWithText(nativeString("Message \$agentName", "Molty"), useUnmergedTree = true).assertIsDisplayed()
      val blank = editor.getUnclippedBoundsInRoot()
      assertComposerControlsVisible(talkActive = true)
      composeRule.onNodeWithText("GPT-5.2", useUnmergedTree = true).assertIsDisplayed()

      editor.performTextReplacement("Bonjour OpenClaw")
      editor.assertTextEquals("Bonjour OpenClaw")
      val typed = editor.getUnclippedBoundsInRoot()
      val layouts = mutableListOf<TextLayoutResult>()
      editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
      val layout = layouts.single()
      val lineHeight = with(composeRule.density) { (layout.getLineBottom(0) - layout.getLineTop(0)).toDp() }
      val maximumBlankHeight = maxOf(48.dp, lineHeight * 2) + 1.dp
      measurements += "fontScale=$scale: blank=$blank, typed=$typed, greetingLines=${layout.lineCount}, blankHeightLimit=$maximumBlankHeight"
      if (blank.bottom - blank.top > maximumBlankHeight) {
        failures += "fontScale=$scale: an empty localized hint must not consume more than two text lines or a touch target"
      }
      if (layout.lineCount > 2) {
        failures += "fontScale=$scale: a short greeting must stay readable instead of wrapping into a narrow column"
      }
      assertComposerControlsVisible(talkActive = true)
    }
    assertTrue((failures + measurements).joinToString("\n"), failures.isEmpty())
  }

  @Test
  fun narrowFrenchMultilineDraftKeepsTalkAndRunControlsVisibleWithKeyboardOpen() {
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("fr"))
    showChat(viewportWidth = 320.dp, fontScale = { 1.5f }, talkActive = true)
    val editor = composerEditor()
    val draft = "Un\ndeux\ntrois\nquatre\ncinq\nsix"
    editor.performTextReplacement(draft)
    editor.assertTextEquals(draft)
    assertComposerControlsVisible(talkActive = true)
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun composerResizeScreenshotProof() {
    val height = mutableStateOf(720.dp)
    showChat(viewportWidth = 320.dp, viewportHeight = { height.value }, fontScale = { 2f }, useChatShell = true)
    val editor = composerEditor()
    editor.performClick().performTextReplacement("Short viewport draft")
    applyChatImeInsets()
    composeRule.runOnIdle { height.value = 360.dp }
    composeRule.waitForIdle()
    System.getenv("OPENCLAW_CHAT_WORK_PROOF_DIR")?.let { path ->
      val folder = File(path).apply { mkdirs() }
      val image = composeRule.onNodeWithTag("chat-viewport").captureToImage().asAndroidBitmap()
      assertTrue(image.width >= 320 && image.height >= 360)
      File(folder, "composer-resize.png").outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
    }
    assertCompleteComposerLineAboveIme()
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun composerViewportPreservesManualScrollAndRevealsSelectionAfterResize() {
    val height = mutableStateOf(720.dp)
    val offset = mutableStateOf(IntOffset.Zero)
    showChat(viewportWidth = 360.dp, viewportHeight = { height.value }, fontScale = { 2f }, useChatShell = true, viewportOffset = { offset.value })
    val editor = composerEditor()
    val draft = (1..20).joinToString("\n") { "Draft line $it" }
    editor.performClick().performTextReplacement(draft)
    val identity = editor.fetchSemanticsNode().id
    val range = { editor.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange] }
    val atEnd = range().value()
    assertTrue("Long draft scrolls to its caret", atEnd > 0f)
    editor.performTouchInput { swipeDown() }
    composeRule.waitForIdle()
    val reading = range().value()
    assertTrue("Manual scroll moves away from the caret", reading < atEnd)
    composeRule.runOnIdle { offset.value = IntOffset(0, 1) }
    composeRule.waitForIdle()
    assertEquals("Unrelated placement must not snap manual reading back", reading, range().value(), 1f)
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(0, 0, false)) }
    composeRule.waitForIdle()
    assertEquals("Moving selection reveals the start, not the bottom", 0f, range().value(), 1f)
    applyChatImeInsets()
    composeRule.runOnIdle { height.value = 360.dp }
    composeRule.waitForIdle()
    assertCompleteComposerLineAboveIme()
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(draft.length, draft.length, false)) }
    composeRule.waitForIdle()
    assertCompleteComposerLineAboveIme()
    assertTrue("Moving selection reveals the final line", range().value() > 0f)
    assertEquals(identity, editor.fetchSemanticsNode().id)
    editor.assertTextEquals(draft).assertIsFocused()
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun expandedSelectionFollowsTheMovedHandleWithoutResettingManualReading() {
    showChat(viewportWidth = 360.dp, viewportHeight = { 720.dp }, useChatShell = true)
    val editor = composerEditor()
    val draft = (1..20).joinToString("\n") { "Draft line $it" }
    editor.performClick().performTextReplacement(draft)
    val identity = editor.fetchSemanticsNode().id
    val end = draft.length

    fun select(
      start: Int,
      finish: Int,
    ) {
      editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(start, finish, false)) }
      composeRule.waitForIdle()
      assertEquals(TextRange(start, finish), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
    }

    fun assertVisible(offset: Int) {
      val layouts = mutableListOf<TextLayoutResult>()
      editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
      val caret = visibleCaret(editor, layouts.single(), offset)
      val height = editor.fetchSemanticsNode().boundsInRoot.height
      assertTrue("Moved selection offset $offset must be wholly visible: $caret in height=$height", caret.top >= 0f && caret.bottom <= height)
    }

    select(end - 4, end)
    select(0, end)
    captureComposerProof("editor-selection-start")
    assertVisible(0)
    assertEquals("Moving the start must preserve the end", end, editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange].end)

    // Reading away from the chosen handle is intentional. A settings event recomposes
    // the actual input pill without changing its text, selection, or viewport geometry.
    editor.performTouchInput { swipeUp() }
    composeRule.waitForIdle()
    val reading = editor.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()
    assertTrue("Manual reading must move away from the first line", reading > 0f)
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","thinkingLevel":"high","thinkingLevels":[{"id":"high","label":"high"}]}}""",
      )
    }
    composeRule.waitForIdle()
    assertEquals("high", controller.thinkingLevel.value)
    assertEquals("Unrelated recomposition must preserve manual reading", reading, editor.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value(), 0f)
    assertEquals(TextRange(0, end), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])

    select(0, 0)
    assertVisible(0)
    select(0, end)
    assertVisible(end)
    select(end / 2, end)
    assertVisible(end / 2)
    select(end / 2, 0)
    assertVisible(0)
    select(end, 0)
    assertVisible(end)
    select(end, end - 4)
    assertVisible(end - 4)
    assertEquals("Selection changes must keep the same editor", identity, editor.fetchSemanticsNode().id)
    editor.assertTextEquals(draft).assertIsFocused()
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", shadows = [ShortcutKeyCharacterMap::class])
  fun nativePageDownMovesOneVisibleEditorPage() = assertNativeEditorPage(direction = 1, extend = false)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", shadows = [ShortcutKeyCharacterMap::class])
  fun nativePageUpMovesOneVisibleEditorPage() = assertNativeEditorPage(direction = -1, extend = false)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", shadows = [ShortcutKeyCharacterMap::class])
  fun nativeShiftPageDownExtendsOneVisibleEditorPage() = assertNativeEditorPage(direction = 1, extend = true)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", shadows = [ShortcutKeyCharacterMap::class])
  fun nativeShiftPageUpExtendsOneVisibleEditorPage() = assertNativeEditorPage(direction = -1, extend = true)

  private fun assertNativeEditorPage(
    direction: Int,
    extend: Boolean,
  ) {
    showChat(viewportWidth = 360.dp, viewportHeight = { 720.dp }, useChatShell = true)
    val editor = composerEditor()
    val draft = (1..20).joinToString("\n") { "Draft line $it" }
    editor.performClick().performTextReplacement(draft)
    val identity = editor.fetchSemanticsNode().id
    val layouts = mutableListOf<TextLayoutResult>()
    editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
    val layout = layouts.single()
    assertEquals(20, layout.lineCount)
    val anchor = layout.getLineStart(10) + 4
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(anchor, anchor, false)) }
    composeRule.waitForIdle()
    val visibleHeight = editor.fetchSemanticsNode().boundsInRoot.height
    assertTrue("The field must be a viewport, not the whole buffer", visibleHeight < layout.size.height)
    val cursor = layout.getCursorRect(anchor)
    val expected = layout.getOffsetForPosition(Offset(cursor.left, cursor.top + direction * visibleHeight))
    assertTrue("An interior page must not jump to either buffer edge", expected > 0 && expected < draft.length)
    assertTrue("Paging must move in the requested direction", (expected - anchor) * direction > 0)
    composeRule.runOnIdle {
      if (extend) insetView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SHIFT_LEFT))
      val meta = if (extend) KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON else 0
      val key = if (direction > 0) KeyEvent.KEYCODE_PAGE_DOWN else KeyEvent.KEYCODE_PAGE_UP
      for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
        val event = KeyEvent(0L, 0L, action, key, 0, meta)
        if (!insetView.dispatchKeyEventPreIme(event)) insetView.dispatchKeyEvent(event)
      }
      if (extend) insetView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_SHIFT_LEFT))
    }
    composeRule.waitForIdle()
    captureComposerProof("editor-page-${if (direction > 0) "down" else "up"}-${if (extend) "shift" else "caret"}")
    assertEquals(
      "Native paging must use the visible field height=$visibleHeight rather than buffer height=${layout.size.height}",
      if (extend) TextRange(anchor, expected) else TextRange(expected),
      editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange],
    )
    val visible = visibleCaret(editor, layout)
    assertTrue("The paged endpoint must remain visible", visible.top >= 0f && visible.bottom <= visibleHeight)
    assertEquals(identity, editor.fetchSemanticsNode().id)
    editor.assertTextEquals(draft).assertIsFocused()
  }

  @Test
  fun multilineDraftGrowsThroughSixLinesAndStopsGrowingAtTheSeventh() {
    showChat(viewportWidth = 360.dp, viewportHeight = { 640.dp })
    val editor = composerEditor()
    val heights =
      (1..7).map { lineCount ->
        val draft = (1..lineCount).joinToString("\n") { line -> "Line $line" }
        editor.performTextReplacement(draft)
        editor.assertTextEquals(draft)
        editor.getUnclippedBoundsInRoot().let { bounds -> bounds.bottom - bounds.top }
      }

    heights.take(6).zipWithNext().forEachIndexed { index, (current, next) ->
      assertTrue("The editor must grow from ${index + 1} to ${index + 2} visible lines", next > current)
    }
    assertEquals("The seventh line must scroll inside the six-line editor", heights[5], heights[6])
    assertComposerControlsVisible(primaryAction = "Send")
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun shortImeViewportKeepsCompleteDraftLineAndActionsAcrossResize() {
    val width = mutableStateOf(720.dp)
    val height = mutableStateOf(720.dp)
    val fontScale = mutableStateOf(1f)
    showChat(
      viewportHeight = { height.value },
      fontScale = { fontScale.value },
      useChatShell = true,
      currentViewportWidth = { width.value },
    )
    val editor = composerEditor()
    editor.performClick()
    editor.performTextReplacement("Short viewport draft")
    val editorId = editor.fetchSemanticsNode().id
    applyChatImeInsets()

    for (viewportWidth in listOf(720.dp, 320.dp, 360.dp, 720.dp)) {
      composeRule.runOnIdle { width.value = viewportWidth }
      for (scale in listOf(1f, 1.5f, 2f)) {
        composeRule.runOnIdle { fontScale.value = scale }
        for (viewportHeight in listOf(720.dp, 460.dp, 360.dp, 720.dp)) {
          composeRule.runOnIdle { height.value = viewportHeight }
          composeRule.waitForIdle()
          editor.assertTextEquals("Short viewport draft")
          assertEquals("Resizing must retain the same editor", editorId, editor.fetchSemanticsNode().id)
          assertCompleteComposerLineAboveIme()
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun shortImeComposerKeepsMultilineSelectionAndAuxiliaryRecoveryThenSends() {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = AndroidScreenshotFixture.gatewayId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "Test gateway",
      ),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val height = mutableStateOf(720.dp)
    val viewModel = showChat(viewportWidth = 720.dp, viewportHeight = { height.value }, fontScale = { 1.5f }, useChatShell = true)
    val owner = viewModel.captureChatShareOwner()
    val sendJob = AtomicReference<Job?>(null)
    withChatSendRequests(onSendJob = sendJob::set) { sent ->
      composeRule.runOnIdle {
        viewModel.chatComposerState.addAttachments(
          owner,
          listOf(PendingAttachment(id = "draft-note", fileName = "draft-note.txt", mimeType = "text/plain", base64 = "SGVsbG8=")),
        )
        viewModel.chatComposerState.reportAttachmentOmission(owner, 1)
      }
      val steps = List(20) { "Compact viewport progress step ${it + 1}" }
      showProgressCard(viewModel, steps)
      val editor = composerEditor()
      val draft = "Editable first line\nSecond line\nThird line\nFourth line\nFifth line\nSixth line"
      editor.performClick()
      editor.performTextReplacement(draft)
      editor.performSemanticsAction(SemanticsActions.SetSelection) { action -> assertTrue(action(4, 4, false)) }
      val editorId = editor.fetchSemanticsNode().id
      applyChatImeInsets()
      composeRule.runOnIdle { height.value = 360.dp }
      composeRule.waitForIdle()
      editor.assertTextEquals(draft)
      assertEquals(TextRange(4), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      assertCompleteComposerLineAboveIme()
      editor.performTextInput(" inserted")
      val edited = draft.substring(0, 4) + " inserted" + draft.substring(4)
      editor.assertTextEquals(edited)
      assertCompleteComposerLineAboveIme()

      for (page in listOf("Permissions", "Context")) {
        if (page == "Permissions") {
          composeRule.onNodeWithContentDescription(nativeString("Add attachment")).assertIsDisplayed().performClick()
        }
        val action =
          if (page == "Context") {
            openContextMenu()
          } else {
            composeRule.onNodeWithContentDescription(nativeString(page)).performScrollTo()
          }.assertIsDisplayed().assertHasClickAction()
        val bounds = action.getUnclippedBoundsInRoot()
        val viewport = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
        assertTrue("Compact settings retain complete control targets", bounds.right - bounds.left >= 36.dp && bounds.bottom - bounds.top >= 48.dp)
        if (page == "Context") {
          assertTrue("The context menu row remains above the IME", bounds.left >= viewport.left && bounds.right <= viewport.right && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom - 220.dp)
        }
        action.performClick()
        composeRule.onNode(isDialog()).assertIsDisplayed()
        composeRule.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString(if (page == "Context") "Context window" else "Permissions"))).assertIsDisplayed()
        composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { assertTrue(it()) }
        composeRule.onNode(isDialog()).assertDoesNotExist()
        editor.assertTextEquals(edited)
        assertEquals("Compact settings preserve the editor", editorId, editor.fetchSemanticsNode().id)
        assertEquals(TextRange(13), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      }

      composeRule.onNodeWithContentDescription(nativeString("Details")).assertIsDisplayed().performClick()
      composeRule.onNodeWithContentDescription(nativeString("Permissions")).assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Context")).assertDoesNotExist()
      for (viewportHeight in listOf(720.dp, 360.dp)) {
        composeRule.runOnIdle { height.value = viewportHeight }
        composeRule.waitForIdle()
        composeRule.onAllNodesWithContentDescription(nativeString("Remove attachment")).assertCountEquals(1)
        val details =
          composeRule
            .onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Details")))
            .assert(hasAnyAncestor(hasTestTag("chat-viewport")))
            .getUnclippedBoundsInRoot()
        val viewport = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
        assertTrue(
          "Details must stay inside the current pane above the IME: $details within $viewport",
          details.left >= viewport.left && details.right <= viewport.right &&
            details.top >= viewport.top && details.bottom <= viewport.bottom - 220.dp,
        )
        composeRule.onNode(isDialog()).assertDoesNotExist()
        val close = composeRule.onNodeWithContentDescription(nativeString("Close")).assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue("Close must remain a complete action target", close.bottom - close.top >= 48.dp && close.right - close.left >= 48.dp)
      }
      composeRule.onNodeWithContentDescription(nativeString("Dismiss attachment warning")).performScrollTo().performClick()
      composeRule.onNodeWithContentDescription(nativeString("Dismiss attachment warning")).assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Remove attachment")).performScrollTo().performClick()
      composeRule.onNodeWithText("draft-note.txt").assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Expand progress card")).performScrollTo().performClick()
      composeRule.onNodeWithTag("chat-progress-card").performScrollTo()
      composeRule.onNodeWithText(steps.last()).performScrollTo().assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Close")).assertIsDisplayed().performClick()
      editor.assertTextEquals(edited)
      composeRule.onNodeWithContentDescription(nativeString("Details")).performClick()
      composeRule.runOnIdle {
        checkNotNull(insetView.findViewTreeOnBackPressedDispatcherOwner()).onBackPressedDispatcher.onBackPressed()
      }
      composeRule.onNodeWithText(nativeString("Details")).assertDoesNotExist()
      editor.assertTextEquals(edited)
      assertEquals("Disclosing auxiliary content must not replace the editor", editorId, editor.fetchSemanticsNode().id)

      for (viewportHeight in listOf(720.dp, 360.dp)) {
        composeRule.runOnIdle { height.value = viewportHeight }
        composeRule.waitForIdle()
        editor.assertTextEquals(edited)
        assertEquals(TextRange(13), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
        assertCompleteComposerLineAboveIme()
      }
      assertTrue("The edited draft must still have a routable owner", controller.isCurrentComposerOwner(owner))
      editor.performSemanticsAction(SemanticsActions.OnClick) { assertTrue(it()) }
      val send =
        composeRule
          .onNodeWithContentDescription(nativeString("Send"))
          .assertIsEnabled()
          .fetchSemanticsNode()
          .config[SemanticsActions.OnClick]
          .action!!
      // An IME commit and send may arrive before the next recomposition or flow collection.
      composeRule.runOnIdle {
        checkNotNull(insetView.onCreateInputConnection(EditorInfo())).commitText(" final", 1)
        assertTrue(send())
      }
      awaitChatSendSettlement(viewModel, owner, sendJob, sent)
      assertEquals(JsonPrimitive(edited.substring(0, 13) + " final" + edited.substring(13)), sent.single()["message"])
      editor.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("")))
    }
  }

  private fun withChatSendRequests(
    onSendJob: (Job) -> Unit = {},
    responseGate: CompletableDeferred<Unit>? = null,
    onAbort: (JsonObject) -> Unit = {},
    assertions: (ConcurrentLinkedQueue<JsonObject>) -> Unit,
  ) {
    val sent = ConcurrentLinkedQueue<JsonObject>()
    val requestField = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalRequest = requestField.get(controller) as suspend (String, String, String?) -> String
    val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
      if (method == "chat.abort") onAbort(Json.parseToJsonElement(requireNotNull(params)).jsonObject)
      if (method == "chat.send") {
        val payload = Json.parseToJsonElement(requireNotNull(params)).jsonObject
        onSendJob(currentCoroutineContext().job)
        sent.add(payload)
        responseGate?.await()
        buildJsonObject {
          put("runId", payload.getValue("idempotencyKey"))
          put("status", JsonPrimitive("started"))
        }.toString()
      } else {
        originalRequest(gatewayId, method, params)
      }
    }
    try {
      requestField.set(controller, request)
      assertions(sent)
    } finally {
      responseGate?.complete(Unit)
      requestField.set(controller, originalRequest)
    }
  }

  private fun awaitChatSendSettlement(
    viewModel: MainViewModel,
    owner: ChatComposerOwner,
    sendJob: AtomicReference<Job?>,
    sent: ConcurrentLinkedQueue<JsonObject>,
  ) {
    // Room resumes outside Compose's dispatcher; request entry precedes durable
    // settlement and the ViewModel's draft clearing.
    val send =
      object : IdlingResource {
        override val isIdleNow: Boolean
          get() = sendJob.get()?.isCompleted == true && owner !in viewModel.chatComposerState.sendStates.value

        override fun getDiagnosticMessageIfBusy(): String =
          "Chat send requests=${sent.size} completed=${sendJob.get()?.isCompleted} " +
            "state=${viewModel.chatComposerState.sendStates.value[owner]}"
      }
    composeRule.registerIdlingResource(send)
    try {
      composeRule.waitForIdle()
    } finally {
      composeRule.unregisterIdlingResource(send)
    }
    assertFalse("The admitted send must finish normally", checkNotNull(sendJob.get()).isCancelled)
  }

  @Test
  @Config(shadows = [ShortcutKeyCharacterMap::class])
  fun undoRedoPublishesCanonicalDraftBeforeSendAndRestore() {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val savedDrafts = SavedStateHandle()
    val viewModel = showChat(useChatShell = true, savedStateHandle = savedDrafts)
    val owner = viewModel.captureChatShareOwner()
    val otherOwner = owner.copy(sessionKey = "agent:main:other-draft")
    val store = viewModel.chatComposerState
    composeRule.runOnIdle { store.textDrafts[otherOwner] = "Other conversation" }
    val editor = composerEditor()
    editor.performClick().performTextReplacement("Base")
    // Move away and back so the legacy field recomposes a forced undo snapshot.
    composeRule.runOnIdle { dispatchHardwareKey(insetView, KeyEvent.KEYCODE_DPAD_LEFT) }
    composeRule.waitForIdle()
    composeRule.runOnIdle { dispatchHardwareKey(insetView, KeyEvent.KEYCODE_DPAD_RIGHT) }
    composeRule.waitForIdle()
    editor.performTextInput(" suffix")
    editor.assertTextEquals("Base suffix")

    fun command(key: Int) {
      insetView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT))
      for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
        insetView.dispatchKeyEvent(KeyEvent(0L, 0L, action, key, 0, KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON))
      }
      insetView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT))
    }
    composeRule.runOnIdle {
      command(KeyEvent.KEYCODE_Z)
      assertEquals("Undo must synchronously update the canonical draft", "Base", store.textDrafts[owner])
      val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(savedDrafts["chat-composer-text-drafts"]))
      assertEquals("Base", restored[owner])
      assertEquals("Other conversation", restored[otherOwner])
    }
    editor.assertTextEquals("Base")
    composeRule.runOnIdle {
      command(KeyEvent.KEYCODE_Y)
      assertEquals("Redo must synchronously update the canonical draft", "Base suffix", store.textDrafts[owner])
      val restored = ChatComposerTextDraftStore(initial = chatComposerTextDraftsFromSnapshot(savedDrafts["chat-composer-text-drafts"]))
      assertEquals("Redo must synchronously persist the draft", "Base suffix", restored[owner])
    }
    editor.assertTextEquals("Base suffix")
    composeRule.runOnIdle {
      command(KeyEvent.KEYCODE_Z)
      val send = store.beginSend(owner)
      assertEquals(ChatComposerSendStartResult.Started, send.result)
      assertEquals("Base", checkNotNull(send.request).message)
      assertEquals("Other conversation", store.textDrafts[otherOwner])
    }
  }

  // Robolectric 4.16.1 only handles Shift in its character map. Real Android
  // reports control characters for Ctrl+letters, allowing Compose's shortcut path.
  @org.robolectric.annotation.Implements(android.view.KeyCharacterMap::class)
  class ShortcutKeyCharacterMap : org.robolectric.shadows.ShadowKeyCharacterMap() {
    companion object {
      @JvmStatic
      @org.robolectric.annotation.Implementation(methodName = "nativeGetCharacter")
      fun shortcutCharacter(
        ptr: Long,
        keyCode: Int,
        metaState: Int,
      ): Char =
        if (metaState and KeyEvent.META_CTRL_ON != 0 && keyCode in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z) {
          (keyCode - KeyEvent.KEYCODE_A + 1).toChar()
        } else {
          org.robolectric.shadows.ShadowKeyCharacterMap
            .nativeGetCharacter(ptr, keyCode, metaState)
        }
    }
  }

  private fun applyChatImeInsets() {
    val keyboard = with(composeRule.density) { 220.dp.roundToPx() }
    val navigation = with(composeRule.density) { 24.dp.roundToPx() }
    composeRule.runOnIdle {
      ViewCompat.dispatchApplyWindowInsets(
        insetView,
        WindowInsetsCompat
          .Builder()
          .setInsets(WindowInsetsCompat.Type.navigationBars(), Insets.of(0, 0, 0, navigation))
          .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, keyboard))
          .setVisible(WindowInsetsCompat.Type.ime(), true)
          .build(),
      )
    }
    composeRule.waitForIdle()
    assertEquals("The real shell must receive the IME insets", keyboard to keyboard, observedBottomInsets)
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun detailsBlocksPhysicalTypingUntilClosed() =
    assertDetailsBlocksInput { view ->
      { dispatchHardwareKey(view, KeyEvent.KEYCODE_X) }
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun detailsBlocksPreImeEnterUntilClosed() =
    assertDetailsBlocksInput { view ->
      { dispatchHardwareKey(view, KeyEvent.KEYCODE_ENTER) }
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun detailsBlocksPendingSoftwareImeCommitUntilClosed() =
    assertDetailsBlocksInput { view ->
      val connection = checkNotNull(view.onCreateInputConnection(EditorInfo()))
      val commit: () -> Unit = { connection.commitText("hidden IME input", 1) }
      commit
    }

  private fun dispatchHardwareKey(
    view: View,
    keyCode: Int,
  ) {
    for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
      val event = KeyEvent(action, keyCode)
      if (!view.dispatchKeyEventPreIme(event)) view.dispatchKeyEvent(event)
    }
  }

  private fun assertDetailsBlocksInput(prepareInput: (View) -> () -> Unit) {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val height = mutableStateOf(720.dp)
    val viewModel = showChat(viewportWidth = 720.dp, viewportHeight = { height.value }, useChatShell = true)
    val owner = viewModel.captureChatShareOwner()
    val sendJob = AtomicReference<Job?>(null)
    withChatSendRequests(onSendJob = sendJob::set) { sent ->
      val editor = composerEditor()
      val draft = "Visible draft"
      editor.performClick().performTextReplacement(draft)
      assertEquals(TextRange(draft.length), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      val editorId = editor.fetchSemanticsNode().id
      applyChatImeInsets()
      for (viewportHeight in listOf(360.dp, 720.dp, 360.dp)) {
        composeRule.runOnIdle { height.value = viewportHeight }
        editor.assertIsFocused().assertTextEquals(draft)
      }
      val attemptInput = composeRule.runOnIdle { prepareInput(insetView) }
      // Robolectric cannot dismiss its native magnifier when a pointer click disables the field.
      // Open Details through accessibility; the assertions exercise real queued IME/key input.
      composeRule.onNodeWithContentDescription(nativeString("Details")).performSemanticsAction(SemanticsActions.OnClick) { assertTrue(it()) }
      composeRule.runOnIdle { attemptInput() }
      composeRule.waitForIdle()
      composeRule.runOnIdle {
        assertEquals("Details must not permit hidden draft edits", draft, viewModel.chatComposerState.textDrafts[owner])
        assertTrue("Details must not send the hidden draft", sent.isEmpty())
        assertFalse("Details must not begin send admission", owner in viewModel.chatComposerState.sendStates.value)
      }
      composeRule.onNodeWithContentDescription(nativeString("Close")).assertIsDisplayed().performClick()
      editor.assertTextEquals(draft)
      assertEquals("Details must retain the same editor", editorId, editor.fetchSemanticsNode().id)
      assertEquals(TextRange(draft.length), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      editor.performSemanticsAction(SemanticsActions.OnClick) { assertTrue(it()) }
      composeRule.runOnIdle { dispatchHardwareKey(insetView, KeyEvent.KEYCODE_X) }
      editor.assertTextEquals(draft + "x")
      composeRule.runOnIdle {
        checkNotNull(insetView.onCreateInputConnection(EditorInfo())).commitText(" visible IME input", 1)
      }
      val edited = draft + "x visible IME input"
      editor.assertTextEquals(edited)
      composeRule.runOnIdle { dispatchHardwareKey(insetView, KeyEvent.KEYCODE_ENTER) }
      awaitChatSendSettlement(viewModel, owner, sendJob, sent)
      assertEquals(listOf(JsonPrimitive(edited)), sent.map { it["message"] })
      editor.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("")))
    }
  }

  private fun assertCompleteComposerLineAboveIme() {
    val editor = composerEditor()
    val layouts = mutableListOf<TextLayoutResult>()
    editor.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
    val layout = layouts.single()
    val lineHeight = with(composeRule.density) { (layout.getLineBottom(0) - layout.getLineTop(0)).toDp() }
    val bounds = editor.getUnclippedBoundsInRoot()
    assertTrue(
      "A complete editable line must fit after IME/resize: $bounds, line=$lineHeight",
      bounds.bottom - bounds.top >= lineHeight,
    )
    assertComposerControlsVisible(primaryAction = "Send")
    val visibleBottom = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot().bottom - 220.dp
    assertTrue("The complete line must remain above the real IME", bounds.bottom <= visibleBottom)
    val send = composeRule.onNodeWithContentDescription(nativeString("Send")).getUnclippedBoundsInRoot()
    assertTrue("The complete action target must remain above the real IME", send.bottom <= visibleBottom)
    val node = editor.fetchSemanticsNode()
    val caret = visibleCaret(editor, layout).translate(node.positionInRoot)
    val caretTop = with(composeRule.density) { caret.top.toDp() }
    val caretBottom = with(composeRule.density) { caret.bottom.toDp() }
    assertTrue("The whole caret must be visible inside the editor: $caret within $bounds", caretTop >= bounds.top && caretBottom <= bounds.bottom)
  }

  private fun visibleCaret(
    editor: SemanticsNodeInteraction,
    layout: TextLayoutResult,
    offset: Int = editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange].end,
  ): androidx.compose.ui.geometry.Rect {
    var displacement = Offset.Zero
    // GetTextLayoutResult is unscrolled. Measure and restore the field's actual scroll offset
    // before comparing its cursor with viewport bounds, including wrapped drafts at large fonts.
    // Compose omits scroll actions when the full text already fits.
    val scroll =
      editor.fetchSemanticsNode().config.getOrNull(SemanticsActions.ScrollByOffset)
        ?: run {
          // Legacy value fields expose their scrolled text through layout coordinates,
          // not ScrollByOffset semantics. Measure actual placement without assuming
          // the cursor is visible; this also catches resize-only scroll regressions.
          val root = editor.fetchSemanticsNode().layoutInfo

          fun textLeaf(info: androidx.compose.ui.layout.LayoutInfo): androidx.compose.ui.layout.LayoutInfo? {
            val children =
              info.javaClass.methods
                .first { it.name.startsWith("getChildren$") && it.parameterCount == 0 }
                .invoke(info) as List<*>
            if (children.isEmpty() && info.width == layout.size.width && info.height == layout.size.height) return info
            return children.filterIsInstance<androidx.compose.ui.layout.LayoutInfo>().firstNotNullOfOrNull(::textLeaf)
          }
          val leaf = checkNotNull(textLeaf(root)) { "Missing placed text layout" }
          val origin = leaf.coordinates.localToRoot(Offset.Zero) - editor.fetchSemanticsNode().positionInRoot
          return layout.getCursorRect(offset).translate(origin)
        }
    composeRule.runOnIdle {
      val clock =
        object : MonotonicFrameClock {
          private var time = 0L

          override suspend fun <R> withFrameNanos(onFrame: (Long) -> R): R = onFrame(time.also { time += 16_000_000L })
        }
      runBlocking(clock) {
        displacement = scroll(Offset(0f, -layout.size.height.toFloat()))
        scroll(-displacement)
      }
    }
    // ScrollState places text at integer pixels; animation consumption can retain a fractional remainder.
    return layout.getCursorRect(offset).translate(Offset(displacement.x.roundToInt().toFloat(), displacement.y.roundToInt().toFloat()))
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun reviewMenuLoadsCurrentConversationSnapshotAndRetiresOnSessionSwitch() {
    val reviewPrefs = SecurePrefs(app, app.getSharedPreferences("chat-review-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val liveRuntime = NodeRuntime(app, reviewPrefs, NodeRuntimeMode.Live, initialForeground = false, initialReconnectSuppressed = true)
    val liveController = ReflectionHelpers.getField<ChatController>(liveRuntime, "chat")
    val gateway = NodeRuntimeGatewayTestFixture(liveRuntime)
    val mounted = mutableStateOf(true)
    val pendingResponse = AtomicReference<CompletableDeferred<String>?>(null)
    val releaseSessions = CompletableDeferred<Unit>()
    val otherSession = "agent:main:review-other"
    gateway.respond = { request ->
      when (request.method) {
        "chat.history" -> {
          val key = request.params["sessionKey"]?.jsonPrimitive?.content ?: liveController.sessionKey.value
          val id = if (key == otherSession) "review-other" else "review-current"
          """{"sessionId":"$id","messages":[],"sessionInfo":{"key":"$key","sessionId":"$id","agentId":"main"}}"""
        }

        "sessions.list" -> {
          releaseSessions.await()
          val key = liveController.sessionKey.value
          """{"sessions":[{"key":"$key","agentId":"main","displayName":"Current conversation"},{"key":"$otherSession","agentId":"main","displayName":"Other conversation"}]}"""
        }

        "chat.metadata" -> {
          """{"commands":[]}"""
        }

        "sessions.diff" -> {
          checkNotNull(pendingResponse.get()).await()
        }

        else -> {
          null
        }
      }
    }
    try {
      setApplicationRuntime(liveRuntime)
      runBlocking {
        gateway.connect(methods = setOf("agents.list", "chat.history", "chat.metadata", "sessions.list", "sessions.diff"))
      }
      val model = MainViewModel(app, reviewPrefs, SavedStateHandle())
      viewModelStore.put("chat", model)
      composeRule.setContent {
        if (mounted.value) {
          val activity = requireNotNull(LocalActivity.current)
          SideEffect { chatActivity = activity }
          ClawDesignTheme {
            Box(Modifier.size(720.dp)) {
              ChatScreen(
                viewModel = model,
                talkActive = false,
                showSidebarButton = true,
                onOpenSidebar = {},
                onToggleTalk = {},
                onOpenDashboard = {},
                onOpenGatewaySettings = {},
                onOpenProvidersModels = {},
              )
            }
          }
        }
      }
      drainWithMainLooper { gateway.request("sessions.list") }
      assertFalse(model.chatSessions.value.any { it.key == otherSession })
      drainWithMainLooper {
        gateway.await {
          releaseSessions.complete(Unit)
          model.isConnected.value && model.sessionDiffAvailable.value && !model.chatHistoryLoading.value &&
            model.chatSessions.value.any { it.key == otherSession }
        }
      }
      val owner = model.captureChatShareOwner()
      val sessionKey = liveController.sessionKey.value
      val snapshot =
        buildJsonObject {
          put("sessionKey", JsonPrimitive(sessionKey))
          put("additions", JsonPrimitive(1))
          put("deletions", JsonPrimitive(0))
          put(
            "files",
            buildJsonArray {
              add(
                buildJsonObject {
                  put("path", JsonPrimitive("review-fixture.txt"))
                  put("status", JsonPrimitive("added"))
                  put("additions", JsonPrimitive(1))
                  put("deletions", JsonPrimitive(0))
                  put("patch", JsonPrimitive("@@ -0,0 +1 @@\n+Snapshot from the conversation workspace\n"))
                },
              )
            },
          )
        }.toString()

      fun diffRequests() = gateway.requests.filter { it.method == "sessions.diff" }

      fun openReview() {
        val response = CompletableDeferred<String>()
        pendingResponse.set(response)
        composeRule.onNodeWithContentDescription(nativeString("Chat actions")).performClick()
        composeRule.onNodeWithText(nativeString("Review changes")).performClick()
        composeRule.onNodeWithContentDescription(nativeString("Refresh changes")).assertIsNotEnabled()
        drainWithMainLooper { gateway.request("sessions.diff") }
        assertEquals(owner.gatewayStableId, diffRequests().last().gatewayId)
        composeRule
          .onNode(hasText("Snapshot from the conversation workspace", substring = true) and hasAnyAncestor(isDialog()))
          .assertDoesNotExist()
        response.complete(snapshot)
        composeRule.waitUntil(timeoutMillis = 5_000) {
          composeRule
            .onAllNodes(hasText("Snapshot from the conversation workspace", substring = true) and hasAnyAncestor(isDialog()))
            .fetchSemanticsNodes()
            .isNotEmpty()
        }
        composeRule.onNodeWithContentDescription(nativeString("Refresh changes")).assertIsEnabled()
        composeRule
          .onNode(hasText("Snapshot from the conversation workspace", substring = true) and hasAnyAncestor(isDialog()))
          .assertIsDisplayed()
      }
      openReview()
      composeRule.onNodeWithContentDescription(nativeString("Refresh changes")).assertIsDisplayed()
      composeRule.onNode(isDialog()).performTouchInput { swipeDown() }
      composeRule.waitForIdle()
      composeRule.onNodeWithContentDescription(nativeString("Close review")).assertIsDisplayed()
      val request = diffRequests().single().params
      assertEquals(JsonPrimitive(sessionKey), request["sessionKey"])
      assertEquals(JsonPrimitive(owner.agentId), request["agentId"])
      assertEquals(JsonPrimitive("uncommitted"), request["scope"])
      composeRule.waitForIdle()
      composeRule.runOnIdle { model.chatComposerState.textDrafts[owner] = "Keep my draft" }
      composeRule.onNodeWithText("Snapshot from the conversation workspace", substring = true).performTouchInput {
        down(center)
        moveTo(center, delayMillis = 700)
        up()
      }
      composeRule.onNodeWithText(nativeString("To chat")).performClick()
      composeRule.waitForIdle()
      composeRule.onNode(isDialog()).assertDoesNotExist()
      drainWithMainLooper { gateway.awaitWire() }
      composeRule.runOnIdle {
        assertEquals("Keep my draft\nreview-fixture.txt:1-1 (After | Uncommitted)\n```txt\nSnapshot from the conversation workspace\n```", model.chatComposerState.textDrafts[owner])
        assertEquals(
          "Reference added to chat",
          org.robolectric.shadows.ShadowToast
            .getTextOfLatestToast(),
        )
        assertFalse("Referencing code must not send the draft", gateway.requests.any { it.method == "chat.send" })
      }

      openReview()
      val reviewDialog = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
      composeRule.runOnIdle { reviewDialog.onBackPressedDispatcher.onBackPressed() }
      composeRule.waitForIdle()
      composeRule.onNode(isDialog()).assertDoesNotExist()
      openReview()
      val other = model.chatSessions.value.first { it.key != sessionKey }
      composeRule.runOnIdle { model.switchChatSession(other.key, other.ownerAgentId) }
      composeRule.waitUntil { !model.isCurrentChatComposerOwner(owner) }
      composeRule.waitForIdle()
      composeRule.onNode(isDialog()).assertDoesNotExist()
      composeRule.onNodeWithContentDescription(nativeString("Refresh changes")).assertDoesNotExist()
      composeRule.onNodeWithText("Snapshot from the conversation workspace", substring = true).assertDoesNotExist()
      drainWithMainLooper { gateway.awaitWire() }
      assertEquals("Retiring review must not reload it for the next conversation", 3, diffRequests().size)
    } finally {
      releaseSessions.complete(Unit)
      pendingResponse.get()?.complete("{}")
      try {
        composeRule.runOnIdle { mounted.value = false }
        composeRule.waitForIdle()
        viewModelStore.clear()
      } finally {
        setApplicationRuntime(runtime)
        runBlocking { gateway.close() }
      }
    }
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortSheetSurfaceStaysInsideTheActivityFoldPane() {
    showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp })
    composeRule.onNodeWithContentDescription(nativeString("Thinking")).performClick()
    composeRule.waitForIdle()
    val dialog = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    assertNotSame(chatActivity.window, dialog.window)
    assertTrue(dialog.isShowing)
    val cases =
      listOf(
        emptyList<DisplayFeature>() to Rect(0, 0, 800, 800),
        listOf(testFold(Rect(390, 0, 410, 800))) to Rect(0, 0, 390, 800),
        listOf(testFold(Rect(0, 390, 800, 410))) to Rect(0, 0, 800, 390),
      )
    for ((features, pane) in cases) {
      composeRule.runOnIdle { runBlocking { sheetFeatures.publish(features) } }
      composeRule.waitForIdle()
      val surface = effortSheetSurfaceBounds(dialog, renderedPopoverColor)
      assertTrue("The rendered Thinking Surface $surface must fit Activity pane $pane", pane.contains(surface))
      assertTrue("A benign remap retains the actual native opening", dialog === ShadowDialog.getLatestDialog())
      composeRule.onNodeWithText(nativeString("Fast mode")).performScrollTo().assertIsDisplayed()
    }
    composeRule.runOnIdle { dialog.onBackPressedDispatcher.onBackPressed() }
    composeRule.onNode(isDialog()).assertDoesNotExist()
  }

  private fun effortSheetSurfaceBounds(
    dialog: ComponentDialog,
    surfaceColor: Color = renderedSheetColor,
  ): Rect =
    composeRule.runOnIdle {
      val root = checkNotNull(dialog.window).decorView
      val bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
      try {
        root.draw(Canvas(bitmap))
        var left = bitmap.width
        var top = bitmap.height
        var right = 0
        var bottom = 0
        for (y in 0 until bitmap.height) {
          for (x in 0 until bitmap.width) {
            if (bitmap.getPixel(x, y) == surfaceColor.toArgb()) {
              left = minOf(left, x)
              top = minOf(top, y)
              right = maxOf(right, x + 1)
              bottom = maxOf(bottom, y + 1)
            }
          }
        }
        assertTrue("The actual Thinking Surface must render", right > left && bottom > top)
        val activityOrigin = IntArray(2).also(chatActivity.window.decorView::getLocationOnScreen)
        val dialogOrigin = IntArray(2).also(root::getLocationOnScreen)
        Rect(left, top, right, bottom).apply {
          offset(dialogOrigin[0] - activityOrigin[0], dialogOrigin[1] - activityOrigin[1])
        }
      } finally {
        bitmap.recycle()
      }
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchSheetSurfaceAndLastRowStayInSafePanes() = assertBranchPanes(LayoutDirection.Ltr)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchSheetSurfaceAndLastRowStayInRtlSafePanes() = assertBranchPanes(LayoutDirection.Rtl)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchSheetRealRowSwitchesTheLiteralFixture() =
    withBranchRequests { _, calls, _ ->
      openBranchSheet(calls)
      branchRow(2).assertIsEnabled().performTouchInput {
        down(center)
        up()
      }
      awaitBranchSwitch(calls)
      assertEquals(
        "android-screenshot-branch-02",
        controller.messages.value
          .lastOrNull()
          ?.entryId,
      )
      composeRule.onNode(isDialog()).assertDoesNotExist()
      val request = calls.single { it.method == "sessions.branches.switch" }
      assertEquals(JsonPrimitive(AndroidScreenshotFixture.mainSessionKey), request.params["sessionKey"])
      assertEquals(JsonPrimitive("main"), request.params["agentId"])
      assertEquals(JsonPrimitive("android-screenshot-branch-02"), request.params["leafEntryId"])
      assertEquals(
        "android-screenshot-branch-02",
        controller.sessionBranches.value
          .single { it.active }
          .leafEntryId,
      )
    }

  private fun assertBranchPanes(direction: LayoutDirection) =
    withBranchRequests(direction = direction) { _, calls, _ ->
      val editor = composerEditor()
      editor.performTextReplacement("branch reading draft")
      editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(2, 7, false)) }
      val editorId = editor.fetchSemanticsNode().id
      val dialog = openBranchSheet(calls)
      val cases =
        listOf(
          emptyList<DisplayFeature>() to Rect(0, 0, 800, 800),
          listOf(testFold(Rect(240, 0, 260, 800))) to Rect(260, 0, 800, 800),
          listOf(testFold(Rect(390, 0, 410, 800))) to
            if (direction == LayoutDirection.Rtl) Rect(410, 0, 800, 800) else Rect(0, 0, 390, 800),
          listOf(testFold(Rect(0, 390, 800, 410))) to Rect(0, 0, 800, 390),
          listOf(testFold(Rect(0, 150, 800, 800))) to Rect(0, 0, 800, 150),
        )
      var listId: Int? = null
      for ((features, pane) in cases) {
        composeRule.runOnIdle { runBlocking { sheetFeatures.publish(features) } }
        composeRule.waitForIdle()
        val surface = effortSheetSurfaceBounds(dialog)
        assertTrue("Actual Branch Material Surface $surface must fit Activity pane $pane", pane.contains(surface))
        assertTrue("Safe remaps keep the native branch window", dialog === ShadowDialog.getLatestDialog())
        val list = branchList()
        if (listId != null) {
          assertEquals(listId, list.fetchSemanticsNode().id)
          assertTrue(
            "A safe remap must retain reading position before any new scroll",
            list.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f,
          )
        }
        list.performScrollToNode(hasText("Release plan 12"))
        branchRow(12).assertIsDisplayed()
        listId = list.fetchSemanticsNode().id
        assertTrue(list.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value() > 0f)
      }
      composeRule.runOnIdle { dialog.onBackPressedDispatcher.onBackPressed() }
      composeRule.onNode(isDialog()).assertDoesNotExist()
      editor.assertTextEquals("branch reading draft")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertEquals(TextRange(2, 7), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsHeldTouchAfterUnsafeRecovery() = assertTerminalBranchInput(keyboard = false)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsHeldEnterAfterUnsafeRecovery() = assertTerminalBranchInput(keyboard = true)

  private fun assertTerminalBranchInput(keyboard: Boolean) {
    val postHistoryListReply = BranchPostHistoryListReplyHold()
    withBranchRequests(holdPostHistoryListReply = postHistoryListReply) { _, calls, release ->
      val old = openBranchSheet(calls)
      val row = branchRow(2).assertIsEnabled().assertIsDisplayed()
      val bounds = row.getUnclippedBoundsInRoot()
      val x = (bounds.left.value + bounds.right.value) / 2
      val y = (bounds.top.value + bounds.bottom.value) / 2
      if (keyboard) {
        composeRule.runOnIdle { assertTrue(sheetComposeView(old).requestFocusFromTouch()) }
        row.performSemanticsAction(SemanticsActions.RequestFocus) { assertTrue(it()) }
        row.assertIsFocused()
      }
      val time = SystemClock.uptimeMillis()
      composeRule.mainClock.autoAdvance = false
      composeRule.runOnUiThread {
        if (keyboard) {
          assertTrue(checkNotNull(old.window).decorView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER)))
        } else {
          assertTrue(sheetTouch(old, MotionEvent.ACTION_DOWN, x, y, time, time))
        }
        val deliveries = sheetFeatures.deliveries
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
        assertEquals(deliveries + 2, sheetFeatures.deliveries)
        assertTrue("Release reaches the still-attached original branch window", old.isShowing)
        if (keyboard) {
          checkNotNull(old.window).decorView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
        } else {
          sheetTouch(old, MotionEvent.ACTION_UP, x, y, time, time + 40)
        }
      }
      composeRule.mainClock.autoAdvance = true
      composeRule.waitForIdle()
      assertEquals("Recovered geometry cannot authorize A's held input", 0, calls.count { it.method == "sessions.branches.switch" })
      composeRule.onNode(isDialog()).assertDoesNotExist()
      val fresh = openBranchSheet(calls)
      assertNotSame(old.window, fresh.window)
      postHistoryListReply.armed.complete(Unit)
      branchRow(2).performTouchInput {
        down(center)
        up()
      }
      awaitPostHistoryBranchList(postHistoryListReply)
      assertEquals(
        "android-screenshot-branch-02",
        controller.messages.value
          .lastOrNull()
          ?.entryId,
      )
      assertFalse("The post-history listing reply is still held", release.isCompleted)
      assertTrue("The switch has not completed at transcript publication", controller.sessionBranchSwitching.value)
      assertFalse("The original opening remains retired", old.isShowing)
      assertTrue("The fresh native dialog remains open until switch completion", fresh.isShowing)
      composeRule.onNode(isDialog()).assertExists()
      composeRule.onNodeWithText("Release plan 02: review this alternative before preparing the release.").assertExists()

      composeRule.runOnIdle { release.complete(Unit) }
      awaitBranchSwitch(calls)
      assertFalse("The completed fresh opening must close", fresh.isShowing)
      composeRule.onNode(isDialog()).assertDoesNotExist()
      assertEquals(
        "android-screenshot-branch-02",
        controller.messages.value
          .lastOrNull()
          ?.entryId,
      )
      assertEquals(1, calls.count { it.method == "sessions.branches.switch" })
    }
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsQueuedSelectionAcrossAuthoritativeAba() = assertStaleBranchTarget(refresh = false, aba = true)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsQueuedRefreshAcrossAuthoritativeAba() = assertStaleBranchTarget(refresh = true, aba = true)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsQueuedSelectionAfterSessionChange() = assertStaleBranchTarget(refresh = false, aba = false)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsQueuedRefreshAfterSessionChange() = assertStaleBranchTarget(refresh = true, aba = false)

  private fun assertStaleBranchTarget(
    refresh: Boolean,
    aba: Boolean,
  ) = withBranchRequests { model, calls, _ ->
    val action =
      if (refresh) {
        composeRule.onNodeWithContentDescription(nativeString("Chat actions")).performClick()
        checkNotNull(
          composeRule
            .onNodeWithText(nativeString("Switch branch"))
            .fetchSemanticsNode()
            .config[SemanticsActions.OnClick]
            .action,
        )
      } else {
        openBranchSheet(calls)
        checkNotNull(branchRow(2).fetchSemanticsNode().config[SemanticsActions.OnClick].action)
      }
    val before = controller.selectionGeneration.value
    val original = controller.sessionKey.value
    composeRule.mainClock.autoAdvance = false
    composeRule.runOnUiThread {
      val beforeDispatch = calls.toList()
      val operation = queueBranchAction(action)
      assertEquals("The tested operation must still be queued before the owner changes", beforeDispatch, calls.toList())
      // Main.immediate would publish inline on Main; keep real selection work on IO.
      runBlocking(Dispatchers.IO) {
        withTimeout(5_000) {
          controller.switchSession("agent:main:branch-other", "main")
          if (aba) controller.switchSession(original, "main")
          while (controller.historyLoading.value || controller.sessionBranchesLoading.value) delay(1)
          if (aba) controller.sessionBranches.first { it.size == 12 }
        }
      }
      assertTrue(controller.selectionGeneration.value > before)
      val authoritative = controller.selectionGeneration.value

      fun assertMirrorGap() {
        assertEquals("The authoritative generation must remain fixed during dispatch", authoritative, controller.selectionGeneration.value)
        assertEquals("The displayed generation must still lag during dispatch", before, model.chatSelectionGeneration.value)
      }
      assertMirrorGap()
      if (aba) {
        assertEquals(original, controller.sessionKey.value)
        assertTrue(controller.sessionBranches.value.any { it.leafEntryId == "android-screenshot-branch-02" && !it.active })
      }
      calls.clear()
      val forbiddenMethod = if (refresh) "sessions.branches.list" else "sessions.branches.switch"
      runBlocking {
        withTimeout(5_000) {
          while (true) {
            assertMirrorGap()
            composeRule.mainClock.advanceTimeBy(0, ignoreFrameDuration = true)
            assertMirrorGap()
            if (calls.any { it.method == forbiddenMethod }) break
            if (operation.isCompleted) {
              assertFalse("The queued operation must finish normally, not be canceled before admission", operation.isCancelled)
              break
            }
            delay(1)
          }
        }
      }
      assertMirrorGap()
      assertEquals(
        "The queued opening cannot borrow the new owner or ABA generation",
        0,
        calls.count { it.method == forbiddenMethod },
      )
    }
    composeRule.mainClock.autoAdvance = true
    composeRule.waitForIdle()
    composeRule.onNode(isDialog()).assertDoesNotExist()
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRejectsSavedSelectionAfterUnsafeRecovery() =
    withBranchRequests { _, calls, _ ->
      val old = openBranchSheet(calls)
      val select = checkNotNull(branchRow(2).fetchSemanticsNode().config[SemanticsActions.OnClick].action)
      composeRule.mainClock.autoAdvance = false
      composeRule.runOnUiThread {
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
        assertTrue(old.isShowing)
        select()
      }
      composeRule.mainClock.autoAdvance = true
      composeRule.waitForIdle()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })
      composeRule.onNode(isDialog()).assertDoesNotExist()
      val fresh = openBranchSheet(calls)
      assertTrue("Explicit reopening creates a usable branch window", fresh.isShowing)
      assertNotSame(old.window, fresh.window)
      branchRow(2).assertIsEnabled()
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningRefreshesAndDismissesWithoutAdmin() =
    withBranchRequests { model, calls, _ ->
      composeRule.runOnIdle { runtimeScopes().value = listOf("operator.read") }
      composeRule.waitUntil { "operator.admin" !in model.operatorScopes.value }
      val old = openBranchSheet(calls)
      val read = calls.single { it.method == "sessions.branches.list" }
      assertEquals(JsonPrimitive(AndroidScreenshotFixture.mainSessionKey), read.params["sessionKey"])
      assertEquals(JsonPrimitive("main"), read.params["agentId"])
      branchRow(2).assertIsNotEnabled()
      composeRule.runOnIdle { old.onBackPressedDispatcher.onBackPressed() }
      composeRule.onNode(isDialog()).assertDoesNotExist()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchRowsDisableForPendingRun() =
    withBranchRequests { model, calls, _ ->
      val assertDraft = prepareBranchEligibilityDraft()
      composeRule.runOnIdle { controllerFlow<Int>("_pendingRunCount").value = 1 }
      composeRule.waitUntil { model.pendingRunCount.value == 1 }
      val dialog = openBranchSheet(calls)
      val read = calls.single { it.method == "sessions.branches.list" }
      assertEquals(JsonPrimitive(AndroidScreenshotFixture.mainSessionKey), read.params["sessionKey"])
      assertEquals(JsonPrimitive("main"), read.params["agentId"])
      branchList().performScrollToNode(hasText("Release plan 12"))
      val assertReading = captureBranchEligibilityReading(dialog)
      assertBranchMutationInputs(model, pendingRuns = 1)
      branchRow(12).assertIsDisplayed().assertIsNotEnabled()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })

      composeRule.runOnIdle { controllerFlow<Int>("_pendingRunCount").value = 0 }
      composeRule.waitUntil { model.pendingRunCount.value == 0 }
      composeRule.waitForIdle()
      assertBranchMutationInputs(model)
      assertReading()
      branchRow(12).assertIsDisplayed().assertIsEnabled()
      composeRule.runOnIdle { dialog.onBackPressedDispatcher.onBackPressed() }
      composeRule.onNode(isDialog()).assertDoesNotExist()
      assertDraft()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchRowsDisableUntilOutboxRestored() =
    withBranchRequests { model, calls, _ ->
      val assertDraft = prepareBranchEligibilityDraft()
      val dialog = openBranchSheet(calls)
      assertEquals(1, calls.count { it.method == "sessions.branches.list" })
      branchList().performScrollToNode(hasText("Release plan 12"))
      branchRow(12).assertIsDisplayed().assertIsEnabled()
      val assertReading = captureBranchEligibilityReading(dialog)
      // The opening's read may publish restoration, so change it only after that read settles.
      composeRule.runOnIdle { controllerFlow<Boolean>("_outboxPresentationRestored").value = false }
      composeRule.waitUntil { !model.chatOutboxPresentationRestored.value }
      composeRule.waitForIdle()
      assertBranchMutationInputs(model, restored = false)
      assertReading()
      branchRow(12).assertIsDisplayed().assertIsNotEnabled()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })

      composeRule.runOnIdle { controllerFlow<Boolean>("_outboxPresentationRestored").value = true }
      composeRule.waitUntil { model.chatOutboxPresentationRestored.value }
      composeRule.waitForIdle()
      assertBranchMutationInputs(model)
      assertReading()
      branchRow(12).assertIsDisplayed().assertIsEnabled()
      composeRule.runOnIdle { dialog.onBackPressedDispatcher.onBackPressed() }
      composeRule.onNode(isDialog()).assertDoesNotExist()
      assertDraft()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchRowsRespectCanonicalOutboxScope() =
    withBranchRequests { model, calls, _ ->
      val assertDraft = prepareBranchEligibilityDraft()
      val dialog = openBranchSheet(calls)
      branchList().performScrollToNode(hasText("Release plan 12"))
      branchRow(12).assertIsDisplayed().assertIsEnabled()
      val assertReading = captureBranchEligibilityReading(dialog)
      val queued =
        ChatOutboxItem(
          id = "branch-eligibility-queued",
          sessionKey = AndroidScreenshotFixture.mainSessionKey,
          text = "Queued branch eligibility message",
          thinkingLevel = "medium",
          createdAtMs = 1_700_000_000_000,
          status = ChatOutboxStatus.Queued,
          retryCount = 0,
          lastError = null,
          ownerAgentId = "main",
        )
      val cases =
        listOf(
          queued to true,
          queued.copy(id = "branch-eligibility-failed", status = ChatOutboxStatus.Failed, lastError = "Synthetic delivery failure") to true,
          queued.copy(id = "branch-eligibility-ownerless", ownerAgentId = null) to true,
          queued.copy(id = "branch-eligibility-other-session", sessionKey = "agent:main:branch-eligibility-other") to false,
          queued.copy(id = "branch-eligibility-other-agent", sessionKey = "agent:other:branch-eligibility", ownerAgentId = "other") to false,
        )
      for ((item, blocksSwitch) in cases) {
        val items = listOf(item)
        composeRule.runOnIdle { controllerFlow<List<ChatOutboxItem>>("_outboxItems").value = items }
        composeRule.waitUntil { model.chatOutboxItems.value == items }
        composeRule.waitForIdle()
        assertBranchMutationInputs(model, outbox = items)
        assertReading()
        if (item.ownerAgentId == null) {
          assertTrue(
            "The canonical ownerless blocker is excluded from the displayed session outbox",
            outboxItemsForSession(items, AndroidScreenshotFixture.mainSessionKey, AndroidScreenshotFixture.mainSessionKey, "main").isEmpty(),
          )
        }
        val row = branchRow(12).assertIsDisplayed()
        if (blocksSwitch) row.assertIsNotEnabled() else row.assertIsEnabled()
        assertEquals("Eligibility changes do not dispatch a switch", 0, calls.count { it.method == "sessions.branches.switch" })
      }

      composeRule.runOnIdle { controllerFlow<List<ChatOutboxItem>>("_outboxItems").value = emptyList() }
      composeRule.waitUntil { model.chatOutboxItems.value.isEmpty() }
      composeRule.waitForIdle()
      assertBranchMutationInputs(model)
      assertReading()
      branchRow(12).assertIsDisplayed().assertIsEnabled()
      branchList().performScrollToNode(hasText("Release plan 02"))
      branchRow(2).assertIsEnabled().performTouchInput {
        down(center)
        up()
      }
      awaitBranchSwitch(calls)
      assertEquals(
        "android-screenshot-branch-02",
        controller.messages.value
          .lastOrNull()
          ?.entryId,
      )
      composeRule.waitForIdle()
      assertFalse("The completed eligible selection must close its opening", dialog.isShowing)
      composeRule.onNode(isDialog()).assertDoesNotExist()
      composeRule.onNodeWithText("Release plan 02: review this alternative before preparing the release.").assertExists()
      val switched = calls.single { it.method == "sessions.branches.switch" }
      assertEquals(JsonPrimitive(AndroidScreenshotFixture.mainSessionKey), switched.params["sessionKey"])
      assertEquals(JsonPrimitive("main"), switched.params["agentId"])
      assertEquals(JsonPrimitive("android-screenshot-branch-02"), switched.params["leafEntryId"])
      assertDraft()
    }

  private fun prepareBranchEligibilityDraft(): () -> Unit {
    val editor = composerEditor()
    editor.performTextReplacement("branch eligibility draft")
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(2, 7, false)) }
    val editorId = editor.fetchSemanticsNode().id
    return {
      editor.assertTextEquals("branch eligibility draft")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertEquals(TextRange(2, 7), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
    }
  }

  private fun captureBranchEligibilityReading(dialog: ComponentDialog): () -> Unit {
    val list = branchList().fetchSemanticsNode()
    val position = list.config[SemanticsProperties.VerticalScrollAxisRange].value()
    assertTrue("The branch list must have a reading position to preserve", position > 0f)
    return {
      assertTrue("Eligibility changes retain the native opening", dialog.isShowing && dialog === ShadowDialog.getLatestDialog())
      val current = branchList().fetchSemanticsNode()
      assertEquals(list.id, current.id)
      assertEquals("Eligibility changes preserve reading position", position, current.config[SemanticsProperties.VerticalScrollAxisRange].value(), 0f)
    }
  }

  private fun assertBranchMutationInputs(
    model: MainViewModel,
    pendingRuns: Int = 0,
    restored: Boolean = true,
    outbox: List<ChatOutboxItem> = emptyList(),
  ) {
    assertTrue("The row has admin permission", "operator.admin" in runtimeScopes().value)
    assertTrue("The displayed row has admin permission", "operator.admin" in model.operatorScopes.value)
    assertFalse("The branch read has completed", controller.sessionBranchesLoading.value)
    assertFalse("The displayed row is not loading", model.chatSessionBranchesLoading.value)
    assertFalse("No branch switch is in flight", controller.sessionBranchSwitching.value)
    assertFalse("The displayed row is not switching", model.chatSessionBranchSwitching.value)
    assertEquals(pendingRuns, controller.pendingRunCount.value)
    assertEquals(pendingRuns, model.pendingRunCount.value)
    assertEquals(restored, controller.outboxPresentationRestored.value)
    assertEquals(restored, model.chatOutboxPresentationRestored.value)
    assertEquals(outbox, controller.outboxItems.value)
    assertEquals(outbox, model.chatOutboxItems.value)
    assertTrue(controller.sessionBranches.value.any { it.leafEntryId == "android-screenshot-branch-12" && !it.active })
    assertTrue(model.chatSessionBranches.value.any { it.leafEntryId == "android-screenshot-branch-12" && !it.active })
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchSelectionRechecksAuthoritativeEligibilityBeforeQueuedDispatch() =
    withBranchRequests { _, calls, _ ->
      val cases = listOf("admin", "loading", "active", "missing", "switching")
      for (condition in cases) {
        branchDiagnosticCase = condition
        val dialog = openBranchSheet(calls)
        val select = checkNotNull(branchRow(2).fetchSemanticsNode().config[SemanticsActions.OnClick].action)
        val branches = controller.sessionBranches.value
        composeRule.mainClock.autoAdvance = false
        composeRule.runOnUiThread {
          val beforeDispatch = calls.toList()
          assertTrue(select())
          assertEquals("The tested selection must still be queued before eligibility changes", beforeDispatch, calls.toList())
          when (condition) {
            "admin" -> {
              runtimeScopes().value = listOf("operator.read")
            }

            "loading" -> {
              controllerFlow<Boolean>("_sessionBranchesLoading").value = true
            }

            "switching" -> {
              controllerFlow<Boolean>("_sessionBranchSwitching").value = true
            }

            "active" -> {
              controllerFlow<List<ai.openclaw.app.chat.SessionBranch>>("_sessionBranches").value =
                branches.map { it.copy(active = it.leafEntryId == "android-screenshot-branch-02") }
            }

            "missing" -> {
              controllerFlow<List<ai.openclaw.app.chat.SessionBranch>>("_sessionBranches").value =
                branches.filterNot { it.leafEntryId == "android-screenshot-branch-02" }
            }
          }
        }
        composeRule.mainClock.autoAdvance = true
        composeRule.waitForIdle()
        assertEquals("Queued selection must recheck $condition", 0, calls.count { it.method == "sessions.branches.switch" })
        composeRule.runOnIdle {
          runtimeScopes().value = listOf("operator.admin")
          controllerFlow<Boolean>("_sessionBranchesLoading").value = false
          controllerFlow<Boolean>("_sessionBranchSwitching").value = false
          controllerFlow<List<ai.openclaw.app.chat.SessionBranch>>("_sessionBranches").value = branches
          dialog.onBackPressedDispatcher.onBackPressed()
        }
        composeRule.onNode(isDialog()).assertDoesNotExist()
      }
      branchDiagnosticCase = "eligible"
      openBranchSheet(calls)
      branchRow(2).assertIsEnabled().performClick()
      awaitBranchSwitch(calls)
      assertEquals(
        "android-screenshot-branch-02",
        controller.messages.value
          .lastOrNull()
          ?.entryId,
      )
      assertEquals(1, calls.count { it.method == "sessions.branches.switch" })
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun branchOpeningPreservesAdmittedSwitchAndReplacementWindow() =
    withBranchRequests(hold = "sessions.branches.switch") { _, calls, release ->
      val old = openBranchSheet(calls)
      branchRow(2).performClick()
      awaitBranchSwitch(calls, BranchSwitchPhase.Admitted)
      composeRule.runOnUiThread {
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
      }
      composeRule.waitForIdle()
      composeRule.onNode(isDialog()).assertDoesNotExist()
      val fresh = openBranchSheet(calls)
      assertNotSame(old.window, fresh.window)
      assertTrue("The admitted switch remains in flight while B is open", controller.sessionBranchSwitching.value)
      branchRow(2).assertIsNotEnabled()
      val reads = calls.count { it.method == "sessions.branches.list" }
      composeRule.runOnIdle { release.complete(Unit) }
      awaitBranchSwitch(calls)
      val switched = calls.single { it.method == "sessions.branches.switch" }
      assertEquals(JsonPrimitive(AndroidScreenshotFixture.mainSessionKey), switched.params["sessionKey"])
      assertEquals(JsonPrimitive("main"), switched.params["agentId"])
      assertEquals(JsonPrimitive("android-screenshot-branch-02"), switched.params["leafEntryId"])
      assertEquals(
        "android-screenshot-branch-02",
        controller.messages.value
          .last()
          .entryId,
      )
      assertEquals("Only the controller performs post-switch reconciliation", reads + 1, calls.count { it.method == "sessions.branches.list" })
      assertTrue("Completion retires only its origin, never replacement B", fresh.isShowing)
    }

  @Test
  @Config(
    sdk = [34],
    qualifiers = "w1000dp-h1000dp-mdpi",
    instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"],
  )
  fun branchSelectionSemanticsFollowSuccessfulSwitchAndReopen() {
    withBranchRequests { _, calls, _ ->
      openBranchSheet(calls)
      val original = branchRow(1)
      val alternative = branchRow(2)
      original.assertIsDisplayed()
      original.assertIsNotEnabled()
      original.assertIsSelected()
      alternative.assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
      alternative.assertIsEnabled()
      alternative.performClick()
      composeRule.waitForIdle()
      awaitBranchSwitch(calls)
      composeRule.onNode(isDialog()).assertDoesNotExist()
      val request = calls.single { it.method == "sessions.branches.switch" }
      assertEquals(JsonPrimitive("android-screenshot-branch-02"), request.params["leafEntryId"])

      openBranchSheet(calls)
      branchRow(1).assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
      branchRow(1).assertIsEnabled()
      branchRow(2).assertIsSelected()
      branchRow(2).assertIsNotEnabled()
      assertEquals(1, calls.count { it.method == "sessions.branches.switch" })
    }
  }

  @Test
  @Config(
    sdk = [34],
    qualifiers = "w1000dp-h1000dp-mdpi",
    instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"],
  )
  fun branchSelectionSemanticsRemainDistinctWhenReadOnly() {
    withBranchRequests { model, calls, _ ->
      composeRule.runOnIdle { runtimeScopes().value = listOf("operator.read") }
      composeRule.waitUntil { "operator.admin" !in model.operatorScopes.value }
      val dialog = openBranchSheet(calls)
      val original = branchRow(1)
      val alternative = branchRow(2)
      original.assertIsNotEnabled()
      alternative.assertIsNotEnabled()
      alternative.assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
      original.assertIsSelected()
      composeRule.runOnIdle { dialog.onBackPressedDispatcher.onBackPressed() }
      composeRule.waitForIdle()
      composeRule.onNode(isDialog()).assertDoesNotExist()
      assertEquals(0, calls.count { it.method == "sessions.branches.switch" })
    }
  }

  private fun branchRow(index: Int) = composeRule.onNode(hasText("Release plan ${index.toString().padStart(2, '0')}") and hasClickAction() and hasAnyAncestor(isDialog()))

  private fun branchList() = composeRule.onNode(hasScrollAction() and hasAnyAncestor(isDialog()))

  private fun openBranchSheet(calls: Collection<BranchRequest>): ComponentDialog {
    val previousJobs = calls.mapTo(mutableSetOf()) { it.job }
    composeRule.onNodeWithContentDescription(nativeString("Chat actions")).performClick()
    composeRule.onNodeWithText(nativeString("Switch branch")).assertIsEnabled().performClick()
    // Loading stays false while the opening waits for its first Room read.
    var refresh: Job? = null
    composeRule.waitUntil {
      composeRule.runOnIdle {
        refresh = refresh ?: calls.firstOrNull { it.method == "sessions.branches.list" && it.job !in previousJobs }?.job
        refresh?.isCompleted == true && !controller.sessionBranchesLoading.value
      }
    }
    assertFalse("The opening read must finish normally", checkNotNull(refresh).isCancelled)
    composeRule.onNode(isDialog()).assertExists()
    branchRow(2).assertIsDisplayed()
    return checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
  }

  private enum class BranchSwitchPhase { Admitted, Completed }

  /**
   * Waits for selection admission or completion. Its Room work resumes from the
   * database's IO context, which Compose idling cannot see, so a wall-clock poll races slow hosts.
   */
  private fun awaitBranchSwitch(
    calls: Collection<BranchRequest>,
    phase: BranchSwitchPhase = BranchSwitchPhase.Completed,
  ) {
    val selection =
      object : IdlingResource {
        override val isIdleNow: Boolean
          get() {
            val request = calls.lastOrNull { it.method == "sessions.branches.switch" } ?: return false
            return phase == BranchSwitchPhase.Admitted || request.job.isCompleted
          }

        override fun getDiagnosticMessageIfBusy(): String =
          "Branch switch requests=${calls.count { it.method == "sessions.branches.switch" }} " +
            "switching=${controller.sessionBranchSwitching.value} loading=${controller.sessionBranchesLoading.value}"
      }
    composeRule.registerIdlingResource(selection)
    try {
      composeRule.waitForIdle()
    } finally {
      composeRule.unregisterIdlingResource(selection)
    }
    if (phase == BranchSwitchPhase.Completed) {
      assertFalse("The admitted switch has settled", controller.sessionBranchSwitching.value)
    }
  }

  private fun awaitPostHistoryBranchList(hold: BranchPostHistoryListReplyHold) {
    val postHistoryList =
      object : IdlingResource {
        override val isIdleNow: Boolean
          get() = hold.reached.isCompleted

        override fun getDiagnosticMessageIfBusy(): String = "The post-history branch list reply has not been reached"
      }
    composeRule.registerIdlingResource(postHistoryList)
    try {
      composeRule.waitForIdle()
    } finally {
      composeRule.unregisterIdlingResource(postHistoryList)
    }
  }

  private fun showBranchChat(direction: LayoutDirection = LayoutDirection.Ltr): MainViewModel {
    closeNodeRuntimeTestFixture(runtime)
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Branches)
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    controller =
      NodeRuntime::class.java
        .getDeclaredField("chat")
        .apply { isAccessible = true }
        .get(runtime) as ChatController
    setApplicationRuntime(runtime)
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val model =
      showChat(
        viewportWidth = 720.dp,
        viewportHeight = { 720.dp },
        expectedMessageCount = 2,
        layoutDirection = { direction },
        scene = AndroidScreenshotScene.Branches,
      )
    // Room-backed startup and its ViewModel bridges must participate in Compose idleness.
    val readiness =
      object : IdlingResource {
        override val isIdleNow: Boolean
          get() =
            model.chatSessionBranches.value.size == 12 &&
              model.chatOutboxPresentationRestored.value &&
              !model.chatSessionBranchesLoading.value

        override fun getDiagnosticMessageIfBusy(): String =
          "Branch fixture branches=${controller.sessionBranches.value.size}/${model.chatSessionBranches.value.size} " +
            "restored=${controller.outboxPresentationRestored.value}/${model.chatOutboxPresentationRestored.value} " +
            "loading=${controller.sessionBranchesLoading.value}/${model.chatSessionBranchesLoading.value}"
      }
    composeRule.registerIdlingResource(readiness)
    try {
      composeRule.waitForIdle()
    } finally {
      composeRule.unregisterIdlingResource(readiness)
    }
    assertEquals(0, controller.pendingRunCount.value)
    return model
  }

  private data class BranchRequest(
    val method: String,
    val params: JsonObject,
    val job: Job,
  )

  private class BranchPostHistoryListReplyHold {
    val armed = CompletableDeferred<Unit>()
    val reached = CompletableDeferred<Unit>()
  }

  private fun branchEffectJobs(): Set<Job> {
    val jobs = mutableSetOf<Job>()

    fun collect(parent: Job) {
      for (child in parent.children) {
        if (jobs.add(child)) collect(child)
      }
    }
    collect(branchRootEffectJob)
    return jobs
  }

  private fun queueBranchAction(action: () -> Boolean): Job {
    val before = branchEffectJobs()
    assertTrue(action())
    val added = branchEffectJobs() - before
    val operations = added.filter { job -> job.children.none { it in added } }
    assertEquals("The real callback must queue one unambiguous new operation Job", 1, operations.size)
    return operations.single().also {
      assertFalse("The captured operation must still be queued", it.isCompleted)
    }
  }

  private fun disposeBranchFixture(
    release: CompletableDeferred<Unit>,
    observedJobs: Collection<Job>,
  ) {
    val children = branchEffectJobs()
    try {
      composeRule.runOnUiThread { branchRootView.disposeComposition() }
    } finally {
      release.complete(Unit)
      composeRule.mainClock.autoAdvance = true
    }
    composeRule.waitUntil(timeoutMillis = 5_000) {
      children.all { it.isCompleted } && observedJobs.all { it.isCompleted }
    }
    println("Branch fixture cleanup completed: ${children.size} root descendants, ${observedJobs.size} observed RPC jobs")
  }

  private fun withBranchRequests(
    hold: String? = null,
    direction: LayoutDirection = LayoutDirection.Ltr,
    holdPostHistoryListReply: BranchPostHistoryListReplyHold? = null,
    assertions: (MainViewModel, ConcurrentLinkedQueue<BranchRequest>, CompletableDeferred<Unit>) -> Unit,
  ) {
    val model = showBranchChat(direction)
    val calls = ConcurrentLinkedQueue<BranchRequest>()
    val observedJobs = ConcurrentLinkedQueue<Job>()
    val release = CompletableDeferred<Unit>()
    val switchJob = CompletableDeferred<Job>()
    val historyReturned = CompletableDeferred<Unit>()
    val diagnosticRequests = AtomicInteger()
    val diagnosticEvents = AtomicInteger()
    val diagnosticJobs = ConcurrentLinkedQueue<Pair<Int, Job>>()
    val diagnosticLog = ConcurrentLinkedQueue<Pair<Int, String>>()

    fun recordDiagnostic(event: String) {
      val sequence = diagnosticEvents.incrementAndGet()
      if (sequence <= 64) diagnosticLog.add(sequence to event)
    }

    val field = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val original = field.get(controller) as suspend (String, String, String?) -> String
    val request: suspend (String, String, String?) -> String = { gateway, method, params ->
      val label =
        when (method) {
          "sessions.branches.list" -> "list"
          "sessions.branches.switch" -> "switch"
          "chat.history" -> "history"
          else -> null
        }
      val requestId = if (label == null) 0 else diagnosticRequests.incrementAndGet()

      fun recordPhase(phase: String) {
        if (requestId in 1..16) recordDiagnostic("$requestId:$label:$phase")
      }

      if (requestId in 1..16) {
        val job = currentCoroutineContext().job
        diagnosticJobs.add(requestId to job)
        recordPhase("entered")
        job.invokeOnCompletion { recordPhase(if (job.isCancelled) "job-cancelled" else "job-completed") }
      }
      if (method.startsWith("sessions.branches.")) {
        val job = currentCoroutineContext().job
        observedJobs.add(job)
        assertEquals(AndroidScreenshotFixture.gatewayId, gateway)
        calls.add(BranchRequest(method, Json.parseToJsonElement(checkNotNull(params)).jsonObject, job))
        if (method == hold) {
          recordPhase("held")
          release.await()
          recordPhase("released")
        }
      }
      val response =
        try {
          original(gateway, method, params)
        } catch (failure: Throwable) {
          recordPhase("threw")
          throw failure
        }
      recordPhase("returned")
      if (holdPostHistoryListReply?.armed?.isCompleted == true) {
        val job = currentCoroutineContext().job
        if (method == "sessions.branches.switch") {
          assertEquals(JsonPrimitive("android-screenshot-branch-02"), Json.parseToJsonElement(checkNotNull(params)).jsonObject["leafEntryId"])
          assertTrue("Only the fresh positive switch owns the reply hold", switchJob.complete(job))
        } else if (switchJob.isCompleted && switchJob.await() === job) {
          when (method) {
            "chat.history" -> {
              historyReturned.complete(Unit)
            }

            "sessions.branches.list" -> {
              // Initial/reopen reads and other jobs must not be held with this switch's reply.
              assertTrue("Hold only the listing after this switch's history reply", historyReturned.isCompleted)
              assertEquals(
                "android-screenshot-branch-02",
                controller.messages.value
                  .lastOrNull()
                  ?.entryId,
              )
              assertTrue("Hold one post-history listing reply", holdPostHistoryListReply.reached.complete(Unit))
              recordPhase("reply-held")
              release.await()
              recordPhase("reply-released")
            }
          }
        }
      }
      response
    }
    var primaryFailure: Throwable? = null
    try {
      field.set(controller, request)
      assertions(model, calls, release)
    } catch (failure: Throwable) {
      primaryFailure = failure
      // Snapshot before disposal releases gates or cancels jobs. Never log RPC values or errors.
      // These bounded observations do not drain a dispatcher or alter the original timeout.
      runCatching {
        val jobs =
          diagnosticJobs.map { (id, job) ->
            "$id:active=${job.isActive},completed=${job.isCompleted},cancelled=${job.isCancelled}"
          }
        val events = diagnosticLog.sortedBy { it.first }.joinToString(";") { (sequence, event) -> "$sequence:$event" }
        println(
          "Branch diagnostic case=$branchDiagnosticCase " +
            "loading=${controller.sessionBranchesLoading.value}/${model.chatSessionBranchesLoading.value} " +
            "switching=${controller.sessionBranchSwitching.value}/${model.chatSessionBranchSwitching.value} " +
            "historyLoading=${controller.historyLoading.value} releaseCompleted=${release.isCompleted} " +
            "autoAdvance=${composeRule.mainClock.autoAdvance} " +
            "requests=${diagnosticRequests.get()} droppedEvents=${(diagnosticEvents.get() - 64).coerceAtLeast(0)} " +
            "jobs=$jobs events=[$events]",
        )
      }
      throw failure
    } finally {
      branchDiagnosticCase = "default"
      val cleanupFailure = runCatching { disposeBranchFixture(release, observedJobs) }.exceptionOrNull()
      val restoreFailure = runCatching { field.set(controller, original) }.exceptionOrNull()
      if (cleanupFailure != null && restoreFailure != null) cleanupFailure.addSuppressed(restoreFailure)
      (cleanupFailure ?: restoreFailure)?.let { failure ->
        if (primaryFailure != null) primaryFailure.addSuppressed(failure) else throw failure
      }
    }
  }

  @Suppress("UNCHECKED_CAST")
  private fun runtimeScopes() =
    NodeRuntime::class.java
      .getDeclaredField("_operatorScopes")
      .apply { isAccessible = true }
      .get(runtime) as MutableStateFlow<List<String>>

  @Suppress("UNCHECKED_CAST")
  private fun <T> controllerFlow(name: String) =
    ChatController::class.java
      .getDeclaredField(name)
      .apply { isAccessible = true }
      .get(controller) as MutableStateFlow<T>

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortHeldDragPreviewsGaugeAndCommitsOnlyOnRelease() =
    withEffortRequests { model, requests, release ->
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"reason":"patch","session":{"key":"${controller.sessionKey.value}","fastMode":true,"effectiveFastMode":true}}""",
        )
      }
      assertEffortGauge("low", fast = true)
      val lowGauge = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).captureToImage().asAndroidBitmap()
      val dialog = openEffortSheet()
      val (x, y, time) = startEffortDrag(dialog)
      assertEquals("Preview must not dispatch", 0, requests.size)
      assertEquals("Preview must not mutate the authoritative setting", "low", model.chatThinkingLevel.value)
      assertEffortGauge("high", fast = true)
      val previewGauge = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).captureToImage().asAndroidBitmap()
      assertFalse("Fast mode must not mask the previewed effort", lowGauge.sameAs(previewGauge))
      composeRule.runOnUiThread { sheetTouch(dialog, MotionEvent.ACTION_UP, x, y, time, time + 80) }
      composeRule.waitUntil { requests.size == 1 }
      assertEquals(JsonPrimitive("high"), requests.single().second["thinkingLevel"])
      composeRule.runOnIdle { release.complete(Unit) }
      composeRule.waitUntil { model.chatThinkingLevel.value == "high" }
      assertEffortGauge("high", fast = true)
      assertTrue(dialog.isShowing)
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortCancelledDragAndRejectedReleaseRestoreAuthoritativeGauge() =
    withEffortRequests { model, requests, release ->
      val dialog = openEffortSheet()
      val (x, y, time) = startEffortDrag(dialog)
      composeRule.runOnUiThread { sheetTouch(dialog, MotionEvent.ACTION_CANCEL, x, y, time, time + 80) }
      composeRule.waitForIdle()
      assertEquals("A cancelled drag must not dispatch", 0, requests.size)
      assertEffortGauge("low")
      effortSlider().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Low")))

      val (nextX, nextY, nextTime) = startEffortDrag(dialog)
      composeRule.runOnUiThread { sheetTouch(dialog, MotionEvent.ACTION_UP, nextX, nextY, nextTime, nextTime + 80) }
      composeRule.waitUntil { requests.size == 1 }
      composeRule.runOnIdle {
        release.completeExceptionally(GatewayRequestRejected(ErrorShape("FORBIDDEN", "Effort update rejected")))
      }
      composeRule.waitUntil {
        composeRule.runOnIdle { model.chatThinkingLevel.value == "low" && model.chatPendingSessionSettingsKeys.value.isEmpty() }
      }
      assertEffortGauge("low")
      effortSlider().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Low")))
      assertTrue(dialog.isShowing)
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortModelChangeResetsHeldPreviewWithoutReplacingNativeSheet() =
    withEffortRequests { model, requests, release ->
      val dialog = openEffortSheet()
      val staleSelect = checkNotNull(effortSlider().fetchSemanticsNode().config[SemanticsActions.SetProgress].action)
      val (x, y, time) = startEffortDrag(dialog)
      composeRule.mainClock.autoAdvance = false
      composeRule.runOnUiThread {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"session":{"key":"${controller.sessionKey.value}","modelProvider":"openai","model":"effort-proof-second"}}""",
        )
      }
      composeRule.waitUntil { model.chatSelectedModelRef.value == "openai/effort-proof-second" }
      composeRule.runOnUiThread { staleSelect(0f) }
      assertEquals("A saved callback must reject the new model before recomposition", 0, requests.size)
      composeRule.mainClock.autoAdvance = true
      composeRule.waitForIdle()
      assertTrue("A model change must preserve the same native sheet", dialog.isShowing)
      assertTrue(dialog === ShadowDialog.getLatestDialog())
      assertEffortGauge("low")
      effortSlider().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Low")))
      composeRule.runOnUiThread { sheetTouch(dialog, MotionEvent.ACTION_UP, x, y, time, time + 80) }
      composeRule.waitForIdle()
      assertEquals("The old model's held gesture cannot commit to the new model", 0, requests.size)
      val (nextX, nextY, nextTime) = startEffortDrag(dialog)
      composeRule.runOnUiThread { sheetTouch(dialog, MotionEvent.ACTION_UP, nextX, nextY, nextTime, nextTime + 80) }
      composeRule.waitUntil { requests.size == 1 }
      composeRule.runOnIdle { release.complete(Unit) }
      composeRule.waitUntil { model.chatThinkingLevel.value == "high" }
      assertTrue(dialog.isShowing)
    }

  private fun assertEffortGauge(
    level: String,
    fast: Boolean = false,
  ) {
    composeRule
      .onNode(hasContentDescription(nativeString("Thinking")) and hasAnyDescendant(hasTestTag("chat-thinking-gauge")), useUnmergedTree = true)
      .assert(
        SemanticsMatcher.expectValue(
          SemanticsProperties.StateDescription,
          chatThinkingChipStateDescription(
            fast,
            level,
            listOf(ChatThinkingLevelOption("off", "off"), ChatThinkingLevelOption("low", "low"), ChatThinkingLevelOption("high", "high")),
          ),
        ),
      )
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortOpeningRejectsHeldSliderReleaseAfterUnsafeRecovery() =
    withEffortRequests { model, requests, release ->
      val editor = composerEditor()
      editor.performTextReplacement("retained effort draft")
      editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(3, 8, false)) }
      val editorId = editor.fetchSemanticsNode().id
      val old = openEffortSheet()
      val (x, y, time) = startEffortDrag(old)
      assertEquals("Preview must not dispatch a request", 0, requests.size)
      composeRule.mainClock.autoAdvance = false
      composeRule.runOnUiThread {
        val deliveries = sheetFeatures.deliveries
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
        assertEquals(deliveries + 2, sheetFeatures.deliveries)
        assertTrue("Original UP must reach the still-attached A window", old.isShowing)
        sheetTouch(old, MotionEvent.ACTION_UP, x, y, time, time + 80)
      }
      composeRule.mainClock.autoAdvance = true
      composeRule.waitForIdle()
      assertEquals("A's recognized drag cannot commit after unsafe-to-safe recovery", 0, requests.size)
      composeRule.onNode(isDialog()).assertDoesNotExist()
      editor.assertTextEquals("retained effort draft")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertEquals(TextRange(3, 8), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])

      val fresh = openEffortSheet()
      assertNotSame(old.window, fresh.window)
      composeRule.runOnIdle { runBlocking { sheetFeatures.publish(listOf(testFold(Rect(0, 390, 800, 410)))) } }
      composeRule.waitForIdle()
      assertTrue(Rect(0, 0, 800, 390).contains(effortSheetSurfaceBounds(fresh, renderedPopoverColor)))
      val (freshX, freshY, freshTime) = startEffortDrag(fresh)
      composeRule.runOnUiThread { sheetTouch(fresh, MotionEvent.ACTION_UP, freshX, freshY, freshTime, freshTime + 80) }
      composeRule.waitUntil { requests.size == 1 }
      assertEquals(JsonPrimitive("high"), requests.single().second["thinkingLevel"])
      composeRule.runOnIdle { release.complete(Unit) }
      composeRule.waitUntil { model.chatThinkingLevel.value == "high" }
      assertTrue("A valid remap and a fresh full gesture retain the opening", fresh.isShowing)
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortOpeningBRejectsSavedASelectionAndDismissal() =
    withEffortRequests { _, requests, _ ->
      val open =
        checkNotNull(
          composeRule
            .onNodeWithContentDescription(nativeString("Thinking"))
            .fetchSemanticsNode()
            .config[SemanticsActions.OnClick]
            .action,
        )
      val old = openEffortSheet()
      val select = checkNotNull(effortSlider().fetchSemanticsNode().config[SemanticsActions.SetProgress].action)
      val fast =
        checkNotNull(
          composeRule
            .onNodeWithContentDescription(nativeString("Fast mode"))
            .fetchSemanticsNode()
            .config[SemanticsActions.OnClick]
            .action,
        )
      val dismiss =
        checkNotNull(
          composeRule
            .onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss))
            .fetchSemanticsNode()
            .config[SemanticsActions.Dismiss]
            .action,
        )
      composeRule.mainClock.autoAdvance = false
      composeRule.runOnUiThread {
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
        assertTrue("B opens before deferred removal of the still-attached A", old.isShowing)
        assertTrue(open())
        // Material's saved actions still belong to attached A, never to logical opening B.
        select(2f)
        fast()
        dismiss()
        old.onBackPressedDispatcher.onBackPressed()
      }
      composeRule.mainClock.autoAdvance = true
      composeRule.waitForIdle()
      val fresh = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
      assertNotSame(old.window, fresh.window)
      assertEquals(0, requests.size)
      assertTrue("A's late dismissal cannot close B", fresh.isShowing)
      assertTrue(fresh === ShadowDialog.getLatestDialog())
      effortSlider().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Low")))
      composeRule.onNodeWithContentDescription(nativeString("Fast mode")).assertIsEnabled().performClick()
      composeRule.waitUntil { requests.size == 1 }
      assertEquals(JsonPrimitive(true), requests.single().second["fastMode"])
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortOpeningRejectsCommandsAfterComposerOwnerChanges() =
    withEffortRequests { model, requests, _ ->
      val owner = model.captureChatShareOwner()
      openEffortSheet()
      val select = checkNotNull(effortSlider().fetchSemanticsNode().config[SemanticsActions.SetProgress].action)
      val fast =
        checkNotNull(
          composeRule
            .onNodeWithContentDescription(nativeString("Fast mode"))
            .fetchSemanticsNode()
            .config[SemanticsActions.OnClick]
            .action,
        )
      val other = model.chatSessions.value.first { it.key != controller.sessionKey.value }
      composeRule.runOnIdle { model.switchChatSession(other.key, other.ownerAgentId) }
      composeRule.waitUntil { !model.isCurrentChatComposerOwner(owner) }
      composeRule.runOnUiThread {
        select(2f)
        fast()
      }
      composeRule.waitForIdle()
      assertEquals("Old effort actions cannot target either session", 0, requests.size)
      composeRule.onNode(isDialog()).assertDoesNotExist()
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortCommandsRecheckWriteAndFastRunEligibility() =
    withEffortRequests { model, requests, _ ->
      openEffortSheet()
      val select = checkNotNull(effortSlider().fetchSemanticsNode().config[SemanticsActions.SetProgress].action)
      val fast =
        checkNotNull(
          composeRule
            .onNodeWithContentDescription(nativeString("Fast mode"))
            .fetchSemanticsNode()
            .config[SemanticsActions.OnClick]
            .action,
        )
      composeRule.runOnIdle {
        @Suppress("UNCHECKED_CAST")
        val pending =
          ChatController::class.java
            .getDeclaredField("_pendingRunCount")
            .apply { isAccessible = true }
            .get(controller) as MutableStateFlow<Int>
        pending.value = 1
      }
      composeRule.waitUntil { model.pendingRunCount.value > 0 }
      composeRule.runOnUiThread { fast() }
      composeRule.waitForIdle()
      assertEquals("A saved Switch callback must respect a newly active run", 0, requests.size)
      composeRule.runOnIdle {
        controllerFlow<Int>("_pendingRunCount").value = 0
        runtimeScopes().value = listOf("operator.read")
      }
      composeRule.waitUntil { model.pendingRunCount.value == 0 && "operator.write" !in model.operatorScopes.value }
      composeRule.runOnUiThread {
        select(2f)
        fast()
      }
      composeRule.waitForIdle()
      assertEquals("Effort callbacks must recheck write access", 0, requests.size)
    }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortOpeningPreservesAlreadyAdmittedThinkingEffect() = assertAdmittedEffortEffect(fast = false)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun effortOpeningPreservesAlreadyAdmittedFastEffect() = assertAdmittedEffortEffect(fast = true)

  private fun assertAdmittedEffortEffect(fast: Boolean) =
    withEffortRequests { model, requests, release ->
      val owner = model.captureChatShareOwner()
      val session = controller.sessionKey.value
      val old = openEffortSheet()
      if (fast) {
        composeRule.onNodeWithContentDescription(nativeString("Fast mode")).assertIsEnabled().performClick()
      } else {
        effortSlider().performSemanticsAction(SemanticsActions.SetProgress) { assertTrue(it(2f)) }
      }
      composeRule.waitUntil { requests.size == 1 }
      assertFalse(release.isCompleted)
      composeRule.runOnUiThread {
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
      }
      composeRule.waitForIdle()
      composeRule.onNode(isDialog()).assertDoesNotExist()
      val fresh = openEffortSheet()
      assertNotSame(old.window, fresh.window)
      composeRule.runOnIdle { release.complete(Unit) }
      composeRule.waitUntil { composeRule.runOnIdle { session !in model.chatPendingSessionSettingsKeys.value } }
      val (gateway, payload) = requests.single()
      assertEquals(owner.gatewayStableId, gateway)
      assertEquals(JsonPrimitive(session), payload["key"])
      assertEquals(JsonPrimitive(owner.agentId), payload["agentId"])
      if (fast) {
        assertEquals(JsonPrimitive(true), payload["fastMode"])
        assertTrue(
          model.chatSessions.value
            .first { it.key == session }
            .fastMode
            ?.isEnabled == true,
        )
      } else {
        assertEquals(JsonPrimitive("high"), payload["thinkingLevel"])
        assertEquals("high", model.chatThinkingLevel.value)
      }
      assertTrue("An admitted A request completes without closing or retargeting B", fresh.isShowing)
    }

  private fun effortSlider() = composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo))

  private fun openEffortSheet(): ComponentDialog {
    composeRule.onNodeWithContentDescription(nativeString("Thinking")).performClick()
    composeRule.waitForIdle()
    composeRule.onNodeWithText(nativeString("Effort")).assertIsDisplayed()
    return checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
  }

  private fun startEffortDrag(dialog: ComponentDialog): Triple<Float, Float, Long> {
    val slider = effortSlider().assertIsEnabled().assertIsDisplayed()
    val bounds = slider.getUnclippedBoundsInRoot()
    val x = bounds.right.value - 8f
    val y = (bounds.top.value + bounds.bottom.value) / 2f
    val time = SystemClock.uptimeMillis()
    composeRule.runOnUiThread {
      assertTrue("The real slider must receive DOWN", sheetTouch(dialog, MotionEvent.ACTION_DOWN, (bounds.left.value + bounds.right.value) / 2f, y, time, time))
      sheetTouch(dialog, MotionEvent.ACTION_MOVE, x, y, time, time + 32)
      sheetTouch(dialog, MotionEvent.ACTION_MOVE, x, y, time, time + 48)
    }
    composeRule.waitForIdle()
    slider.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("High")))
    return Triple(x, y, time)
  }

  private fun withEffortRequests(
    assertions: (MainViewModel, ConcurrentLinkedQueue<Pair<String, JsonObject>>, CompletableDeferred<Unit>) -> Unit,
  ) {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val model = showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp })
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"${controller.sessionKey.value}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
      )
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"session":{"key":"${controller.sessionKey.value}","thinkingLevel":"low","thinkingLevels":[{"id":"off","label":"off"},{"id":"low","label":"low"},{"id":"high","label":"high"}],"fastMode":false}}""",
      )
    }
    composeRule.runOnIdle { runtimeScopes().value = listOf("operator.read", "operator.write") }
    composeRule.waitUntil {
      model.pendingRunCount.value == 0 && model.chatThinkingLevelSelection.value.options.size == 3 &&
        "operator.write" in model.operatorScopes.value && "operator.admin" !in model.operatorScopes.value
    }
    withSessionPatchRequests { requests, release -> assertions(model, requests, release) }
  }

  private fun withSessionPatchRequests(
    response: (JsonObject) -> String = { payload -> buildJsonObject { put("entry", payload) }.toString() },
    assertions: (ConcurrentLinkedQueue<Pair<String, JsonObject>>, CompletableDeferred<Unit>) -> Unit,
  ) {
    val requests = ConcurrentLinkedQueue<Pair<String, JsonObject>>()
    val release = CompletableDeferred<Unit>()
    val field = ChatController::class.java.getDeclaredField("captureRequestLease").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val original = field.get(controller) as (ChatCacheScope?) -> GatewaySession.RequestLease?
    val capture: (ChatCacheScope?) -> GatewaySession.RequestLease? = { scope ->
      original(scope)?.let { lease ->
        GatewaySession.RequestLease(
          endpointStableId = lease.endpointStableId,
          isCurrentImpl = lease::isCurrent,
          commitIfCurrentImpl = lease::commitIfCurrent,
        ) { method, params, timeout, withEnqueue ->
          if (method == "sessions.patch") {
            val payload = Json.parseToJsonElement(checkNotNull(params)).jsonObject
            withEnqueue { requests.add(lease.endpointStableId to payload) }
            release.await()
            response(payload)
          } else {
            lease.request(method, params, timeout, withEnqueue)
          }
        }
      }
    }
    try {
      field.set(controller, capture)
      assertions(requests, release)
    } finally {
      composeRule.mainClock.autoAdvance = true
      release.complete(Unit)
      field.set(controller, original)
    }
  }

  @Test
  @Config(qualifiers = "en-rUS-w390dp-h844dp-mdpi")
  fun modelSheetKeepsChatVisibleAndSearchesExpandableProviderGroups() {
    showChat(viewportWidth = 390.dp, viewportHeight = { 844.dp })
    composeRule.runOnIdle { controllerFlow<String?>("_defaultModelRef").value = "openai/gpt-5.2" }
    val editor = composerEditor()
    editor.performTextReplacement("Keep this draft")
    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    val window = composeRule.onNode(isDialog()).getUnclippedBoundsInRoot()
    val sheet = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).getUnclippedBoundsInRoot()
    assertTrue("Model sheet must leave chat visible: sheet=$sheet window=$window", sheet.bottom - sheet.top <= (window.bottom - window.top) * 0.6f)
    val composer = composeRule.onNodeWithTag("chat-composer-surface").getUnclippedBoundsInRoot()
    assertTrue("Model menu opens above the composer", sheet.bottom <= composer.top)
    composeRule.onNodeWithText(nativeString("Sign in")).assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("Latest model call")).assertDoesNotExist()
    val provider = composeRule.onNode(hasText("OpenAI") and SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription))
    provider.performScrollTo().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed"))).performClick()
    provider.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    composeRule.onNode(hasText("GPT-5.2") and hasText(nativeString("Default")) and hasClickAction()).assertIsDisplayed()
    composeRule.runOnIdle { controller.handleGatewayEvent("config.changed", "{}") }
    System.getenv("OPENCLAW_CHAT_WORK_PROOF_DIR")?.let { directory ->
      val folder = File(directory).apply { mkdirs() }
      val image =
        composeRule
          .onNodeWithTag("chat-viewport")
          .captureToImage()
          .asAndroidBitmap()
          .copy(Bitmap.Config.ARGB_8888, true)
      composeRule.runOnIdle {
        val root = checkNotNull(checkNotNull(ShadowDialog.getLatestDialog()).window).decorView
        assertEquals(image.width, root.width)
        assertEquals(image.height, root.height)
        root.draw(Canvas(image))
      }
      File(folder, "model-default-change.png").outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
    }
    composeRule.onNodeWithText(nativeString("Default")).assertDoesNotExist()
    composeRule
      .onNodeWithText(nativeString("Default model"))
      .performScrollTo()
      .assertIsDisplayed()
      .assertHasClickAction()
    val search = composeRule.onNodeWithContentDescription(nativeString("Search models"))
    search.performScrollTo().performTextReplacement("no-such-model")
    composeRule.onNodeWithText(nativeString("No matching models")).performScrollTo().assertIsDisplayed()
    composeRule.onNode(hasText("GPT-5.2") and hasClickAction() and hasAnyAncestor(isDialog())).assertDoesNotExist()
    search.performScrollTo().performTextReplacement("gPt-5.2")
    composeRule.onNode(hasText("GPT-5.2") and hasClickAction() and hasAnyAncestor(isDialog())).performScrollTo().assertIsDisplayed()
    composeRule.onNodeWithContentDescription(nativeString("Pin model")).performClick()
    provider.assertIsDisplayed()
    composeRule.onNodeWithContentDescription(nativeString("Providers")).assertDoesNotExist()
    composeRule.runOnIdle { controllerFlow<List<ai.openclaw.app.GatewayModelSummary>>("_modelCatalog").value = emptyList() }
    composeRule.onNodeWithContentDescription(nativeString("Providers")).assertDoesNotExist()
    editor.assertTextEquals("Keep this draft")
  }

  @Test
  @Config(qualifiers = "w320dp-h533dp-240dpi")
  fun modelSheetScrollsWithinSmallWindowWithLargeText() {
    verifyConstrainedModelSheet(320.dp, 500.dp, 1.5f)
  }

  @Test
  @Config(qualifiers = "w640dp-h320dp-240dpi")
  fun modelSheetScrollsWithinLandscapeWindow() {
    verifyConstrainedModelSheet(640.dp, 300.dp, 1f)
  }

  private fun verifyConstrainedModelSheet(
    width: Dp,
    height: Dp,
    fontScale: Float,
  ) {
    showChat(viewportWidth = width, viewportHeight = { height }, fontScale = { fontScale })
    updatePermissions(null, pending = false)
    val editor = composerEditor()
    val draftBounds = editor.getUnclippedBoundsInRoot()
    openContextPicker()
    val window = composeRule.onNode(isDialog()).getUnclippedBoundsInRoot()
    val sheet = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).getUnclippedBoundsInRoot()
    assertTrue("Small window must actually constrain the dialog: $window", window.bottom - window.top < 600.dp)
    assertTrue("Context stays inside the native window: $sheet in $window", sheet.left >= window.left && sheet.right <= window.right && sheet.top >= window.top && sheet.bottom <= window.bottom)
    listOf("18.4k", "840", "\$0.023", "\$0.0030", "\$0.0040", "\$0.0015").forEach { value ->
      composeRule.onNodeWithText(value).performScrollTo().assertIsDisplayed()
    }
    composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { assertTrue(it()) }
    openPermissionPicker()
    val permissionSheet = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).getUnclippedBoundsInRoot()
    assertTrue("Permissions stay inside the native window", permissionSheet.left >= window.left && permissionSheet.right <= window.right && permissionSheet.top >= window.top && permissionSheet.bottom <= window.bottom)
    val sheetList = composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex))
    sheetList.performScrollToNode(hasText(nativeString("Full access")) and hasClickAction())
    composeRule.onNode(hasText(nativeString("Full access")) and hasClickAction()).assertIsDisplayed()
    sheetList.performScrollToNode(hasText(nativeString("Back")) and hasClickAction())
    composeRule.onNodeWithText(nativeString("Back")).performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    val modelSheet = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).getUnclippedBoundsInRoot()
    assertTrue("Models stay inside the native window", modelSheet.left >= window.left && modelSheet.right <= window.right && modelSheet.top >= window.top && modelSheet.bottom <= window.bottom)
    composeRule.onNodeWithContentDescription(nativeString("Search models")).performScrollTo().assertIsDisplayed()
    composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)).performScrollToNode(hasText(nativeString("Default model")))
    composeRule
      .onNodeWithText(nativeString("Default model"))
      .performScrollTo()
      .assertIsDisplayed()
      .assertHasClickAction()
      .performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    assertEquals("Sheet interactions preserve draft bounds", draftBounds, editor.getUnclippedBoundsInRoot())
  }

  @Test
  fun contextMenuOpensUnknownUsageAndTracksAccessiblePressureAndRecovery() {
    showChat(viewportHeight = { 640.dp }, fontScale = { 1.5f })
    val scopes = runtimeScopes()
    composeRule.runOnIdle { scopes.value = listOf("operator.read") }
    composeRule.onNodeWithContentDescription(nativeString("Model")).assertIsNotEnabled()
    composeRule.onNodeWithContentDescription(nativeString("Context")).assertDoesNotExist()
    val context = openContextMenu()
    context.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "109.8k / 272k · 40%"))
    val menuId = composeRule.onNode(isPopup()).fetchSemanticsNode().id
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"session":{"key":"${controller.sessionKey.value}","totalTokens":24000,"totalTokensFresh":true,"contextTokens":200000}}""",
      )
    }
    context.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "24k / 200k · 12%"))
    assertEquals("Usage updates retain the open session menu", menuId, composeRule.onNode(isPopup()).fetchSemanticsNode().id)
    context.assertIsEnabled().performClick()
    composeRule.onNodeWithText("24k / 200k · 12%").assertIsDisplayed()
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"session":{"key":"${controller.sessionKey.value}","totalTokens":null,"contextTokens":0}}""",
      )
    }
    composeRule.onNodeWithText(nativeString("Unknown")).assertIsDisplayed()
    composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)).assertDoesNotExist()
    for (percent in listOf(74, 85, 90, 95, 40)) {
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"session":{"key":"${controller.sessionKey.value}","totalTokens":${percent * 1000},"totalTokensFresh":true,"contextTokens":100000}}""",
        )
      }
      val summary = "${percent}k / 100k · $percent%"
      composeRule.onNodeWithText(summary).assertIsDisplayed()
      composeRule.onNodeWithContentDescription("${nativeString("Context window")}: $summary").assert(
        SemanticsMatcher("context progress follows the current usage") { node ->
          node.config.getOrNull(SemanticsProperties.ProgressBarRangeInfo)?.current == percent / 100f
        },
      )
    }
    val old = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    composeRule.runOnIdle { scopes.value = emptyList() }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    assertFalse("Revoking read access retires the visible Context window", old.isShowing)
    openContextMenu().assertIsNotEnabled()
    composeRule.runOnIdle { scopes.value = listOf("operator.read") }
    composeRule.onNodeWithText(nativeString("Context")).assertIsEnabled().performClick()
    composeRule.onNodeWithText("40k / 100k · 40%").assertIsDisplayed()
  }

  @Test
  fun nativeTalkFallbackIsVisibleInTheChatScreen() {
    val model = showChat(viewportHeight = { 720.dp }, talkActive = true)
    shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)
    val service = android.content.ComponentName(app, "TestSpeechRecognitionService")
    shadowOf(app.packageManager).apply {
      addServiceIfNotPresent(service)
      addIntentFilterForService(service, android.content.IntentFilter(android.speech.RecognitionService.SERVICE_INTERFACE))
    }
    @Suppress("UNCHECKED_CAST")
    val manager =
      (
        NodeRuntime::class.java
          .getDeclaredField("talkMode\$delegate")
          .apply { isAccessible = true }
          .get(runtime)
          as Lazy<ai.openclaw.app.voice.TalkModeManager>
      ).value
    // Seed only the existing config cache; startup and status still belong to the real manager.
    val config =
      ai.openclaw.app.voice.TalkModeGatewayConfigParser.parse(
        Json.parseToJsonElement("""{"talk":{"realtime":{"model":"gpt-live-1-codex"}}}""").jsonObject,
      )
    val cacheClass = Class.forName("ai.openclaw.app.voice.TalkConfigCache")
    val cache =
      cacheClass
        .getDeclaredConstructor(config.javaClass, Boolean::class.javaPrimitiveType)
        .apply { isAccessible = true }
        .newInstance(config, true)

    @Suppress("UNCHECKED_CAST")
    val cacheOwner =
      ai.openclaw.app.voice.TalkModeManager::class.java
        .getDeclaredField("configCache")
        .apply { isAccessible = true }
        .get(manager) as java.util.concurrent.atomic.AtomicReference<Any>
    cacheOwner.set(cache)
    composeRule.runOnIdle { manager.setEnabled(true) }
    composeRule.waitUntil { composeRule.runOnIdle { manager.isListening.value } }
    captureComposerProof("native-talk-fallback")
    composeRule.onNodeWithText("Gateway did not advertise GPT-Live relay support", substring = true).assertIsDisplayed()
    assertEquals(manager.statusText.value, model.talkModeStatusText.value)
    composeRule.onNodeWithText(nativeString("Talk stopped")).assertDoesNotExist()
  }

  @Test
  fun compactPickersExposeFullSettingsWithoutExpandingTheComposer() {
    showChat(viewportWidth = 320.dp, fontScale = { 1.5f }, talkActive = true)
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """
        {"reason":"patch","session":{
          "key":"${AndroidScreenshotFixture.mainSessionKey}",
          "thinkingLevel":"ultra",
          "thinkingLevels":[{"id":"off","label":"off"},{"id":"high","label":"high"}],
          "totalTokens":24000,"totalTokensFresh":true,"contextTokens":200000
        }}
        """.trimIndent(),
      )
    }
    val editor = composerEditor()
    val editorBounds = editor.getUnclippedBoundsInRoot()
    val thinking = composeRule.onNodeWithContentDescription(nativeString("Thinking"))
    assertComposerControlsVisible(talkActive = true, thinkingLabel = "Ultra")

    thinking.performClick()
    composeRule.onNode(isDialog()).assertIsDisplayed()
    composeRule.onNode(isPopup()).assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("Effort")).assertIsDisplayed()
    composeRule.onNodeWithText("Ultra").assertIsDisplayed().assert(hasClickAction().not())
    composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)).assertDoesNotExist()
    listOf(nativeString("Off"), nativeString("High")).forEach { label ->
      composeRule
        .onNode(hasText(label) and hasClickAction())
        .assertIsDisplayed()
        .assertIsEnabled()
        .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
    }
    composeRule.onNodeWithText(nativeString("Faster responses, higher usage of limits.")).assertIsDisplayed()
    assertEquals("Opening effort must not move or shrink the draft", editorBounds, editor.getUnclippedBoundsInRoot())
    composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { dismiss -> assertTrue(dismiss()) }
    composeRule.onNode(isDialog()).assertDoesNotExist()

    openContextPicker()
    composeRule.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Context window"))).assertIsDisplayed()
    composeRule.onNodeWithText("24k / 200k · 12%").assertIsDisplayed()
    listOf(nativeString("Latest run tokens").uppercase(), "18.4k", "840", "\$0.023", nativeString("Cost by type").uppercase(), "\$0.0030", "\$0.0040", nativeString("Cache read"), "\$0.0015").forEach { label ->
      composeRule.onNodeWithText(label).performScrollTo().assertIsDisplayed()
    }
    composeRule.runOnIdle {
      val messages = controllerFlow<List<ChatMessage>>("_messages")
      val latestAssistant = messages.value.indexOfLast { it.role == "assistant" }
      assertTrue("The fixture must contain a real latest assistant message", latestAssistant >= 0)
      messages.value =
        messages.value.mapIndexed { index, message ->
          if (index == latestAssistant) message.copy(cost = ChatMessageCost(total = 0.0123)) else message
        }
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"session":{"key":"${controller.sessionKey.value}","totalTokens":24000,"totalTokensFresh":true,"contextTokens":200000,"inputTokens":18420,"outputTokens":840,"estimatedCostUsd":null}}""",
      )
      assertEquals(
        null,
        controller.sessions.value
          .first { it.key == controller.sessionKey.value }
          .estimatedCostUsd,
      )
    }
    composeRule.onNodeWithText("\$0.012").performScrollTo().assertIsDisplayed()
    composeRule.onNodeWithText(nativeString("Latest model call").uppercase()).performScrollTo().assertIsDisplayed()
    composeRule.onNodeWithText(nativeString("Est. cost")).assertIsDisplayed()
    composeRule.onNodeWithText(nativeString("Cost by type").uppercase()).assertDoesNotExist()
    composeRule.onNodeWithText("\$0.023").assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("Default model")).assertDoesNotExist()
    for (cost in listOf(ChatMessageCost(input = 0.0, output = 0.0, cacheRead = 0.0, cacheWrite = 0.0), null)) {
      composeRule.runOnIdle {
        val messages = controllerFlow<List<ChatMessage>>("_messages")
        val latestAssistant = messages.value.indexOfLast { it.role == "assistant" }
        messages.value = messages.value.mapIndexed { index, message -> if (index == latestAssistant) message.copy(cost = cost) else message }
      }
      if (cost != null) {
        composeRule.onNodeWithText(nativeString("Cost by type").uppercase()).performScrollTo().assertIsDisplayed()
        composeRule.onAllNodesWithText("\$0.00").assertCountEquals(4)
        listOf(nativeString("Cache read"), nativeString("Cache write")).forEach { label ->
          composeRule.onNodeWithText(label).performScrollTo().assertIsDisplayed()
        }
      } else {
        composeRule.onNodeWithText(nativeString("Cost by type").uppercase()).assertDoesNotExist()
        composeRule.onAllNodesWithText("\$0.00").assertCountEquals(0)
      }
      composeRule.onNodeWithText(nativeString("Est. cost")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Latest model call").uppercase()).assertDoesNotExist()
    }
    composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { dismiss -> assertTrue(dismiss()) }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    assertEquals("Dismissing composer settings must preserve the draft", editorBounds, editor.getUnclippedBoundsInRoot())
    assertComposerControlsVisible(talkActive = true, thinkingLabel = "Ultra")

    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","thinkingLevel":"max","thinkingLevels":[{"id":"max","label":"max"}]}}""",
      )
    }
    thinking.assert(
      SemanticsMatcher.expectValue(
        SemanticsProperties.StateDescription,
        nativeString(
          "\$selectedLabel, \$fastModeLabel: \$fastModeState",
          nativeString("Max"),
          nativeString("Fast mode"),
          nativeString("Off"),
        ),
      ),
    )
    thinking.performClick()
    composeRule.onNode(hasText(nativeString("Max")) and hasClickAction()).assertIsDisplayed().assertIsSelected()
  }

  @Test
  fun effortSliderPreviewsAndCommitsEveryAdvertisedLevel() {
    val options =
      listOf(
        ChatThinkingLevelOption(id = "off", label = "Off"),
        ChatThinkingLevelOption(id = "low", label = "Low"),
        ChatThinkingLevelOption(id = "medium", label = "Medium"),
        ChatThinkingLevelOption(id = "high", label = "High"),
        ChatThinkingLevelOption(id = "xhigh", label = "Extra high"),
      )
    var committedId: String? = null
    val selectedId = mutableStateOf("off")
    composeRule.setContent {
      ClawDesignTheme {
        ChatEffortSliderControl(
          options = options,
          selectedId = selectedId.value,
          enabled = true,
          onSelect = { id ->
            committedId = id
            selectedId.value = id
          },
        )
      }
    }
    val slider = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo))
    slider.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, options.first().label))
    composeRule.onNodeWithText(options.first().label).assertIsDisplayed().assert(hasClickAction().not())

    options.drop(1).forEachIndexed { offset, option ->
      val index = offset + 1
      slider.performSemanticsAction(SemanticsActions.SetProgress) { setProgress -> assertTrue(setProgress(index.toFloat())) }
      slider.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, option.label))
      composeRule.onNodeWithText(option.label).assertIsDisplayed().assert(hasClickAction().not())
      composeRule.runOnIdle { assertEquals(option.id, committedId) }
    }
  }

  @Test
  fun effortSliderRestoresTheAuthoritativeLevelWhenACommitIsRejected() {
    val options =
      listOf(
        ChatThinkingLevelOption(id = "off", label = "Off"),
        ChatThinkingLevelOption(id = "low", label = "Low"),
        ChatThinkingLevelOption(id = "high", label = "High"),
      )
    var attemptedId: String? = null
    composeRule.setContent {
      ClawDesignTheme {
        ChatEffortSliderControl(
          options = options,
          selectedId = "off",
          enabled = true,
          onSelect = { id -> attemptedId = id },
        )
      }
    }
    val slider = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo))

    slider.performSemanticsAction(SemanticsActions.SetProgress) { setProgress -> assertTrue(setProgress(2f)) }

    composeRule.runOnIdle { assertEquals("high", attemptedId) }
    slider.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Off"))
    composeRule.onNodeWithText("Off").assertIsDisplayed()
  }

  @Test
  fun binaryEffortOptionsAreIndividuallyAccessible() {
    val selectedId = mutableStateOf("off")
    val options = listOf(ChatThinkingLevelOption("off", "Off"), ChatThinkingLevelOption("high", "High"))
    composeRule.setContent {
      ClawDesignTheme {
        ChatEffortSliderControl(options, selectedId.value, true) { selectedId.value = it }
      }
    }

    composeRule.onNode(hasText("High") and hasClickAction()).assertIsEnabled().performClick()
    composeRule.runOnIdle { assertEquals("high", selectedId.value) }
    composeRule.onNode(hasText("High") and hasClickAction()).assertIsSelected()
    composeRule.onNode(hasText("Off") and hasClickAction()).performClick()
    composeRule.runOnIdle { assertEquals("off", selectedId.value) }
    composeRule.onNode(hasText("Off") and hasClickAction()).assertIsSelected()
  }

  @Test
  fun unknownEffortCanSelectTheFirstAdvertisedOption() {
    val selectedId = mutableStateOf("future-effort")
    val options =
      listOf(
        ChatThinkingLevelOption("off", "Off"),
        ChatThinkingLevelOption("low", "Low"),
        ChatThinkingLevelOption("high", "High"),
      )
    composeRule.setContent {
      ClawDesignTheme {
        ChatEffortSliderControl(options, selectedId.value, true) { selectedId.value = it }
      }
    }

    composeRule.onNode(hasText("Off") and hasClickAction()).assertIsEnabled().performClick()
    composeRule.runOnIdle { assertEquals("off", selectedId.value) }
  }

  @Test
  fun singleEffortOptionDoesNotClaimAnUnknownSelection() {
    composeRule.setContent {
      ClawDesignTheme {
        ChatEffortSliderControl(
          options = listOf(ChatThinkingLevelOption(id = "high", label = "High")),
          selectedId = "future-effort",
          enabled = true,
          onSelect = {},
        )
      }
    }

    composeRule
      .onNode(hasText("High") and hasClickAction())
      .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, false))
    composeRule.onNodeWithContentDescription(nativeString("Selected")).assertDoesNotExist()
  }

  @Test
  fun fastModeGaugeTracksEffortAndRetainsASeparateFastCue() {
    val direction = mutableStateOf(LayoutDirection.Ltr)
    showChat(viewportWidth = 360.dp, viewportHeight = { 640.dp }, layoutDirection = { direction.value })

    fun publishEffort(
      level: String,
      fastMode: Boolean = true,
    ) {
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """
          {"reason":"patch","session":{
            "key":"${AndroidScreenshotFixture.mainSessionKey}",
            "thinkingLevel":"$level",
            "thinkingLevels":[{"id":"off","label":"off"},{"id":"high","label":"high"}],
            "fastMode":$fastMode,"effectiveFastMode":$fastMode
          }}
          """.trimIndent(),
        )
      }
      composeRule.waitForIdle()
    }

    fun capture(label: String) {
      System.getenv("OPENCLAW_CHAT_WORK_PROOF_DIR")?.let { path ->
        val folder = File(path).apply { mkdirs() }
        val image = composeRule.onNodeWithTag("chat-viewport").captureToImage().asAndroidBitmap()
        assertTrue(image.width > 0 && image.height > 0)
        File(folder, "fast-effort-$label.png").outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
      }
    }

    fun assertFastBoltInsideWedge() {
      val gauge = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
      val bolt = composeRule.onNodeWithTag("chat-fast-mode-badge", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
      val touchTarget = composeRule.onNodeWithContentDescription(nativeString("Thinking")).fetchSemanticsNode().boundsInRoot
      val pixelsPerDp = composeRule.density.density
      val pivotX = gauge.center.x
      val pivotY = gauge.top + gauge.height * 0.72f
      val innerArcRadius = gauge.width * 0.43f - pixelsPerDp // Half the 2dp stroke sits inside the red arc.
      val tipX = bolt.left + bolt.width * 0.58f
      val leftX = bolt.left + bolt.width * 0.2f
      val leftY = bolt.top + bolt.height * 0.56f
      val rightX = bolt.left + bolt.width * 0.86f
      val rightY = bolt.top + bolt.height * 0.38f
      assertTrue("Fast bolt must be legible at 360dp: at least 6.5dp wide", bolt.width + 0.5f >= 6.5f * pixelsPerDp)
      assertTrue("The dial needs room for a readable bolt", gauge.width + 0.5f >= 26f * pixelsPerDp)
      assertTrue("The 48dp touch target must remain intact", touchTarget.width + 0.5f >= 48f * pixelsPerDp)
      assertTrue("Fast bolt must be fully inside the dial", bolt.left > gauge.left && bolt.right < gauge.right && bolt.top > gauge.top && bolt.bottom < gauge.bottom)
      assertTrue("Fast bolt must clear the needle pivot", leftX > pivotX + 1.5f * pixelsPerDp)
      assertTrue("Fast bolt must occupy the right wedge", bolt.top < pivotY && bolt.center.y < pivotY + 1.5f * pixelsPerDp)
      assertTrue("The lower bolt tip must align with the needle pivot", kotlin.math.abs(bolt.bottom - pivotY) <= 0.75f * pixelsPerDp)
      val tipDx = tipX - pivotX
      val tipDy = bolt.top - pivotY
      val rightDx = rightX - pivotX
      val rightDy = rightY - pivotY
      assertTrue("Fast bolt must not cover the red arc", maxOf(tipDx * tipDx + tipDy * tipDy, rightDx * rightDx + rightDy * rightDy) < innerArcRadius * innerArcRadius)
      val highNeedleAtTop = pivotX + (pivotY - bolt.top) * 0.5774f + pixelsPerDp // High: 300 degrees, 2dp stroke.
      val highNeedleAtLeft = pivotX + (pivotY - leftY) * 0.5774f + pixelsPerDp
      assertTrue("Fast bolt must not cover the High needle", tipX > highNeedleAtTop && leftX > highNeedleAtLeft)
    }

    publishEffort("off")
    val offGaugeImage = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).captureToImage()
    val offGauge = offGaugeImage.asAndroidBitmap()
    capture("off")
    assertFastBoltInsideWedge()
    val pixels = offGaugeImage.toPixelMap()
    // The bolt sits below this quadrant; only the original Fast red-zone arc paints it red.
    val redZonePixels =
      (pixels.width * 3 / 4 until pixels.width * 19 / 20).sumOf { x ->
        (pixels.height * 3 / 8 until pixels.height / 2).count { y ->
          val color = pixels[x, y]
          color.red > 0.6f && color.red > color.green * 1.4f && color.red > color.blue * 1.2f
        }
      }
    assertTrue("The right red sector must remain visible independently of the Fast badge", redZonePixels >= 3)
    publishEffort("high")
    val highGauge = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).captureToImage().asAndroidBitmap()
    capture("high")
    assertFalse("Effort changes must move the needle even while Fast stays on", offGauge.sameAs(highGauge))
    composeRule.onNodeWithTag("chat-fast-mode-badge", useUnmergedTree = true).assertIsDisplayed()
    composeRule.onNodeWithContentDescription(nativeString("Thinking")).assert(
      SemanticsMatcher.expectValue(
        SemanticsProperties.StateDescription,
        chatThinkingChipStateDescription(true, "high", listOf(ChatThinkingLevelOption("off", "off"), ChatThinkingLevelOption("high", "high"))),
      ),
    )

    composeRule.runOnIdle { direction.value = LayoutDirection.Rtl }
    publishEffort("off")
    capture("rtl-off")
    assertFastBoltInsideWedge()
    val fastOnGauge = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).captureToImage().toPixelMap()
    publishEffort("off", fastMode = false)
    capture("rtl-fast-off")
    composeRule.onNodeWithTag("chat-fast-mode-badge", useUnmergedTree = true).assertDoesNotExist()
    val fastOffGauge = composeRule.onNodeWithTag("chat-thinking-gauge", useUnmergedTree = true).captureToImage().toPixelMap()
    val paintedBoltColumns =
      (0 until fastOnGauge.width).count { x ->
        (0 until fastOnGauge.height).any { y ->
          val on = fastOnGauge[x, y]
          val off = fastOffGauge[x, y]
          on.red > off.red + 0.2f && on.red > on.green * 1.3f
        }
      }
    assertTrue("Fast bolt must paint at least 3.5dp of red width at normal scale", paintedBoltColumns >= 3.5f * composeRule.density.density)
    composeRule.onNodeWithContentDescription(nativeString("Thinking")).assert(
      SemanticsMatcher.expectValue(
        SemanticsProperties.StateDescription,
        chatThinkingChipStateDescription(false, "off", listOf(ChatThinkingLevelOption("off", "off"), ChatThinkingLevelOption("high", "high"))),
      ),
    )
  }

  @Test
  fun effortSheetScrollsFastModeIntoViewOnAConstrainedViewport() {
    showChat(viewportWidth = 320.dp, viewportHeight = { 320.dp }, fontScale = { 2f })
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """
        {"reason":"patch","session":{
          "key":"${AndroidScreenshotFixture.mainSessionKey}",
          "thinkingLevel":"high",
          "thinkingLevels":[{"id":"off","label":"off"},{"id":"low","label":"low"},{"id":"high","label":"high"}]
        }}
        """.trimIndent(),
      )
    }

    composeRule.onNodeWithContentDescription(nativeString("Thinking")).performClick()
    composeRule
      .onNodeWithText(nativeString("Faster responses, higher usage of limits."))
      .performScrollTo()
      .assertIsDisplayed()
    composeRule.onNodeWithContentDescription(nativeString("Fast mode")).assertIsDisplayed()
  }

  @Test
  fun permissionSheetKeepsNativeBackAndDefaultSeparateFromModelSelection() {
    val fontScale = mutableStateOf(1f)
    showChat(viewportWidth = 360.dp, viewportHeight = { 640.dp }, fontScale = { fontScale.value })

    fun sheetBackOwner() =
      checkNotNull(
        WindowInspector
          .getGlobalWindowViews()
          .asReversed()
          .firstNotNullOfOrNull { it.findViewTreeOnBackPressedDispatcherOwner() },
      )

    updatePermissions(null, pending = false)
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    val permissions = composeRule.onNodeWithContentDescription(nativeString("Permissions"))
    permissions.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Policy default"))).performClick()
    composeRule.onNodeWithText(nativeString("Default model")).assertDoesNotExist()
    composeRule.onNode(isPopup()).assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("Back")).assert(hasAnyAncestor(isDialog()))
    composeRule.onNode(hasText(nativeString("Policy default")) and hasClickAction()).assertIsSelected()
    val initialOwner = composeRule.runOnIdle { sheetBackOwner() }
    composeRule.runOnIdle { fontScale.value = 1.2f }
    composeRule.waitForIdle()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    openPermissionPicker()
    composeRule.runOnIdle {
      val recreatedOwner = sheetBackOwner()
      assertTrue("The dialog must actually be recreated", initialOwner !== recreatedOwner)
      recreatedOwner.onBackPressedDispatcher.onBackPressed()
    }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    openPermissionPicker()
    composeRule.onNode(hasText(nativeString("Policy default")) and hasClickAction()).performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()

    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    composeRule.onNodeWithText(nativeString("Policy default")).assertDoesNotExist()
    composeRule
      .onNodeWithText(nativeString("Default model"))
      .performScrollTo()
      .assertIsDisplayed()
      .performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun modelOpeningRevokesHeldTouchBeforeCoalescedRecoveryAndPreservesDraft() = assertTerminalModelInput(keyboard = false)

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun modelOpeningRevokesHeldEnterBeforeCoalescedRecoveryAndPreservesDraft() = assertTerminalModelInput(keyboard = true)

  private fun assertTerminalModelInput(keyboard: Boolean) {
    showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp })
    val editor = composerEditor()
    editor.performTextReplacement("retained selector draft")
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(4, 9, false)) }
    val editorId = editor.fetchSemanticsNode().id
    val before = prefs.modelFavorites.value
    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    composeRule.onNodeWithContentDescription(nativeString("Search models")).performTextReplacement("GPT-5.2")
    composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)).performScrollToNode(hasContentDescription(nativeString("Pin model")))
    val pin = composeRule.onAllNodesWithContentDescription(nativeString("Pin model"))[0].performScrollTo()
    val bounds = pin.getUnclippedBoundsInRoot()
    val dialogBounds = composeRule.onNode(isDialog()).getUnclippedBoundsInRoot()
    assertTrue(
      "The complete Pin target must remain inside the native window after search expands its provider: $bounds within $dialogBounds",
      bounds.left >= dialogBounds.left && bounds.right <= dialogBounds.right && bounds.top >= dialogBounds.top && bounds.bottom <= dialogBounds.bottom,
    )
    val x = (bounds.left.value + bounds.right.value) / 2f
    val y = (bounds.top.value + bounds.bottom.value) / 2f
    val old = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    if (keyboard) {
      composeRule.runOnIdle { assertTrue(sheetComposeView(old).requestFocusFromTouch()) }
      pin.performSemanticsAction(SemanticsActions.RequestFocus) { assertTrue(it()) }
      pin.assertIsFocused()
    }
    val time = SystemClock.uptimeMillis()
    composeRule.mainClock.autoAdvance = false
    composeRule.runOnUiThread {
      if (keyboard) {
        assertTrue(checkNotNull(old.window).decorView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER)))
      } else {
        assertTrue("The real row must consume the original DOWN", sheetTouch(old, MotionEvent.ACTION_DOWN, x, y, time, time))
      }
      val deliveries = sheetFeatures.deliveries
      runBlocking {
        sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
        sheetFeatures.publish(emptyList())
      }
      assertEquals("Both direct producer deliveries precede UP", deliveries + 2, sheetFeatures.deliveries)
      assertTrue("Original UP must reach the still-attached A window", old.isShowing)
      if (keyboard) {
        checkNotNull(old.window).decorView.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
      } else {
        sheetTouch(old, MotionEvent.ACTION_UP, x, y, time, time + 40)
      }
      assertEquals("A's held touch cannot borrow recovered geometry", before, prefs.modelFavorites.value)
    }
    composeRule.mainClock.autoAdvance = true
    composeRule.waitForIdle()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    editor.assertTextEquals("retained selector draft")
    assertEquals(editorId, editor.fetchSemanticsNode().id)
    assertEquals(TextRange(4, 9), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])

    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    composeRule.waitForIdle()
    val fresh = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    assertNotSame(old.window, fresh.window)
    composeRule.onNodeWithContentDescription(nativeString("Search models")).performTextReplacement("GPT-5.2")
    composeRule.onNode(hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)).performScrollToNode(hasContentDescription(nativeString("Pin model")))
    val freshPin = composeRule.onAllNodesWithContentDescription(nativeString("Pin model"))[0].performScrollTo()
    freshPin.performTouchInput {
      down(center)
      up()
    }
    composeRule.waitForIdle()
    val after = prefs.modelFavorites.value.toSet()
    assertEquals("A fresh complete touch still toggles exactly one favorite", 1, ((before.toSet() - after) + (after - before.toSet())).size)
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun composerPickerReplacementRejectsSavedCommandsAndQueuedRemoval() {
    showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp })
    composeRule.runOnIdle {
      val session = controller.sessions.value.first { it.key == controller.sessionKey.value }
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"${session.key}","sessionId":"${session.sessionId}","agentId":"main","permissionMode":"guarded","permissionModePending":false,"totalTokens":24000,"contextTokens":200000}}""",
      )
    }
    for ((page, actionLabel) in listOf("Model" to "Default model", "Context" to null, "Attachments" to "Permissions", "Permissions" to "Read only")) {
      val triggerLabel =
        when (page) {
          "Attachments", "Permissions" -> "Add attachment"
          "Context" -> "Chat actions"
          else -> page
        }
      val trigger = composeRule.onNodeWithContentDescription(nativeString(triggerLabel))
      val open = checkNotNull(trigger.fetchSemanticsNode().config[SemanticsActions.OnClick].action)
      trigger.performClick()
      if (page == "Context") {
        composeRule.onNodeWithText(nativeString("Context")).performClick()
      }
      if (page == "Permissions") {
        composeRule.onNodeWithContentDescription(nativeString("Permissions")).performScrollTo().performClick()
      }
      composeRule.waitForIdle()
      val old = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
      val action =
        if (actionLabel == null) {
          checkNotNull(
            composeRule
              .onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss))
              .fetchSemanticsNode()
              .config[SemanticsActions.Dismiss]
              .action,
          )
        } else {
          checkNotNull(
            composeRule
              .onNode(hasText(nativeString(actionLabel)) and hasClickAction())
              .performScrollTo()
              .fetchSemanticsNode()
              .config[SemanticsActions.OnClick]
              .action,
          )
        }
      val search =
        if (page == "Model") {
          composeRule
            .onNodeWithContentDescription(nativeString("Search models"))
            .fetchSemanticsNode()
            .config[SemanticsActions.SetText]
            .action
        } else {
          null
        }
      val beforeModel = controller.selectedModelRef.value
      val beforePermissions =
        controller.sessions.value
          .first { it.key == controller.sessionKey.value }
          .permissionMode
      composeRule.mainClock.autoAdvance = false
      composeRule.runOnUiThread {
        runBlocking {
          sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
          sheetFeatures.publish(emptyList())
        }
        // Reopen through the attached toolbar; the old action is still attached until the next frame.
        assertTrue(open())
        action()
        search?.invoke(AnnotatedString("stale search"))
        old.onBackPressedDispatcher.onBackPressed()
        assertEquals(beforeModel, controller.selectedModelRef.value)
        assertEquals(
          beforePermissions,
          controller.sessions.value
            .first { it.key == controller.sessionKey.value }
            .permissionMode,
        )
      }
      composeRule.mainClock.autoAdvance = true
      composeRule.waitForIdle()
      if (page == "Context") {
        composeRule.onNodeWithText(nativeString("Context")).performClick()
        composeRule.runOnIdle { old.onBackPressedDispatcher.onBackPressed() }
      }
      if (page == "Permissions") {
        composeRule.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Add attachment"))).assertIsDisplayed()
        composeRule.onNodeWithContentDescription(nativeString("Permissions")).performScrollTo().performClick()
        composeRule.runOnIdle {
          old.onBackPressedDispatcher.onBackPressed()
        }
      }
      val fresh = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
      assertNotSame(old.window, fresh.window)
      assertTrue(fresh.isShowing)
      assertFalse(old.isShowing)
      when (page) {
        "Model" -> {
          composeRule.onNodeWithText(nativeString("Default model")).assertIsDisplayed()
          composeRule.onNodeWithContentDescription(nativeString("Search models")).assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("")))
        }

        "Context" -> {
          composeRule.onNodeWithText("24k / 200k · 12%").assertIsDisplayed()
          composeRule.onNodeWithText(nativeString("Latest run tokens").uppercase()).assertIsDisplayed()
        }

        "Attachments" -> {
          composeRule.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Add attachment"))).assertIsDisplayed()
          composeRule.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, nativeString("Permissions"))).assertDoesNotExist()
          composeRule.onNode(hasText(nativeString("Gallery")) and hasClickAction()).assertIsDisplayed()
        }

        "Permissions" -> {
          composeRule.onNode(hasText(nativeString("Guarded")) and hasClickAction()).assertIsSelected()
        }
      }
      composeRule.runOnIdle { fresh.onBackPressedDispatcher.onBackPressed() }
      composeRule.onNode(isDialog()).assertDoesNotExist()
    }
  }

  @Test
  fun modelSessionLateRetirementCannotRemoveItsReplacement() {
    val model = showChat()
    val owner =
      ChatModelPickerSessionOwner(chatActivity, chatActivity.window.decorView, (chatActivity as LifecycleOwner).lifecycle) {
        model.isCurrentChatComposerOwner(it)
      }
    lateinit var old: ChatModelPickerSession
    lateinit var fresh: ChatModelPickerSession
    composeRule.runOnUiThread {
      owner.publishFeatures(WindowDisplayFeatureSnapshot(ready = true))
      owner.open(model.captureChatShareOwner(), controller.sessionKey.value)
      old = checkNotNull(owner.visible)
      owner.retire(old)
      owner.open(model.captureChatShareOwner(), controller.sessionKey.value)
      fresh = checkNotNull(owner.visible)
      assertNotSame(old, fresh)
      assertFalse(owner.admit(old))
    }
    composeRule.runOnIdle {
      assertTrue(owner.visible === fresh)
      // Invoke the real production owner, not Material semantics on a detached node.
      owner.retire(old)
      assertFalse(owner.admit(old))
    }
    composeRule.runOnIdle {
      assertTrue(owner.visible === fresh)
      owner.dispose()
    }
  }

  private fun sheetComposeView(dialog: ComponentDialog): View {
    fun find(view: View): View? {
      if (view.parent is DialogWindowProvider) return view
      if (view is ViewGroup) {
        for (index in 0 until view.childCount) find(view.getChildAt(index))?.let { return it }
      }
      return null
    }
    return checkNotNull(find(checkNotNull(dialog.window).decorView))
  }

  private fun sheetTouch(
    dialog: ComponentDialog,
    action: Int,
    x: Float,
    y: Float,
    downTime: Long,
    eventTime: Long,
  ): Boolean {
    val event = MotionEvent.obtain(downTime, eventTime, action, x, y, 0)
    try {
      return dialog.dispatchTouchEvent(event)
    } finally {
      event.recycle()
    }
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun modelSelectionPinsNamedDefaultAndKeepsAdmittedEffectOwned() {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    var providersOpened = 0
    val model = showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp }, onOpenProvidersModels = { providersOpened++ })
    val originalOwner = model.captureChatShareOwner()
    val originalSession = controller.sessionKey.value
    composeRule.runOnIdle { controllerFlow<String?>("_defaultModelRef").value = "openai/gpt-5.2" }
    val unavailableReason = AtomicReference<GatewayModelUnavailableReason?>(null)
    val catalogRequests = ConcurrentLinkedQueue<Pair<GatewayModelUnavailableReason?, Job>>()
    val requestField = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalRequest = requestField.get(controller) as suspend (String, String, String?) -> String
    val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
      val reason = unavailableReason.get()
      if (method == "models.list") catalogRequests.add(reason to currentCoroutineContext().job)
      val response = originalRequest(gatewayId, method, params)
      if (method == "models.list") {
        val catalog = Json.parseToJsonElement(response).jsonObject
        val models =
          catalog.getValue("models").jsonArray.map { item ->
            val model = item.jsonObject
            if (model["provider"] == JsonPrimitive("openai") && model["id"] == JsonPrimitive("gpt-5.2")) {
              val wireReason =
                when (reason) {
                  GatewayModelUnavailableReason.MissingAuth -> "missing-auth"
                  GatewayModelUnavailableReason.AuthFailed -> "auth-failed"
                  GatewayModelUnavailableReason.Cooldown -> "cooldown"
                  null -> null
                }
              JsonObject(model + mapOf("available" to JsonPrimitive(reason == null), "unavailableReason" to JsonPrimitive(wireReason)))
            } else {
              model
            }
          }
        JsonObject(catalog + ("models" to JsonArray(models))).toString()
      } else {
        response
      }
    }
    requestField.set(controller, request)
    try {
      withSessionPatchRequests(
        response = { """{"entry":{"key":"$originalSession","modelOverride":null},"resolved":{"modelProvider":"openai","model":"gpt-5.2"}}""" },
      ) { admitted, release ->
        val catalog = controllerFlow<List<GatewayModelSummary>>("_modelCatalog")
        // Commands can arrive before models.list finishes; capture the catalog only after its model exists.
        composeRule.waitUntil { composeRule.runOnIdle { catalog.value.any { it.providerQualifiedRef() == "openai/gpt-5.2" } } }
        val availableCatalog = catalog.value

        fun publishAvailability(reason: GatewayModelUnavailableReason?) {
          val expectedCatalog =
            availableCatalog.map {
              if (it.providerQualifiedRef() == "openai/gpt-5.2") it.copy(available = reason == null, unavailableReason = reason) else it
            }
          val previousRequests = catalogRequests.size
          composeRule.runOnIdle {
            // Retire startup reads and publish through the owner instead of racing its catalog writes.
            unavailableReason.set(reason)
            controller.refreshCommands()
          }
          val catalogRefresh =
            object : IdlingResource {
              override val isIdleNow: Boolean
                get() {
                  val requests = catalogRequests.drop(previousRequests).filter { it.first == reason }
                  return requests.isNotEmpty() && requests.all { it.second.isCompleted } &&
                    model.chatModelCatalog.value == expectedCatalog
                }

              override fun getDiagnosticMessageIfBusy(): String =
                "Catalog availability=$reason requests=${catalogRequests.size - previousRequests} " +
                  "published=${model.chatModelCatalog.value.map { it.unavailableReason }}"
            }
          composeRule.registerIdlingResource(catalogRefresh)
          try {
            composeRule.waitForIdle()
          } finally {
            composeRule.unregisterIdlingResource(catalogRefresh)
          }
          composeRule.runOnIdle {
            assertEquals(
              reason,
              model.chatModelCatalog.value
                .first { it.providerQualifiedRef() == "openai/gpt-5.2" }
                .unavailableReason,
            )
          }
        }

        fun openDefaultRow(): SemanticsNodeInteraction {
          composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
          composeRule.onNode(hasText("OpenAI") and SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription)).performClick()
          return composeRule.onNode(hasText(nativeString("Default")) and hasClickAction())
        }

        for (reason in listOf(GatewayModelUnavailableReason.MissingAuth, GatewayModelUnavailableReason.AuthFailed, GatewayModelUnavailableReason.Cooldown)) {
          publishAvailability(reason)
          val row = openDefaultRow()
          val beforeProviders = providersOpened
          if (reason == GatewayModelUnavailableReason.Cooldown) {
            row.assertIsNotEnabled().performClick()
            composeRule.runOnIdle { (checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog).onBackPressedDispatcher.onBackPressed() }
            assertEquals(beforeProviders, providersOpened)
          } else {
            row.assertIsEnabled().performClick()
            composeRule.runOnIdle { assertEquals("An unavailable default must open Providers", beforeProviders + 1, providersOpened) }
          }
          composeRule.onNode(isDialog()).assertDoesNotExist()
          assertTrue("An unavailable model must not change the override", admitted.isEmpty())
        }

        publishAvailability(null)
        val staleSelect = checkNotNull(openDefaultRow().fetchSemanticsNode().config[SemanticsActions.OnClick].action)
        composeRule.mainClock.autoAdvance = false
        publishAvailability(GatewayModelUnavailableReason.Cooldown)
        composeRule.runOnUiThread {
          assertTrue("The old row remains attached before recomposition", checkNotNull(ShadowDialog.getLatestDialog()).isShowing)
          staleSelect()
          assertTrue("A rendered model must revalidate current availability before selection", admitted.isEmpty())
        }
        composeRule.mainClock.autoAdvance = true
        composeRule.waitForIdle()
        composeRule.runOnIdle { (checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog).onBackPressedDispatcher.onBackPressed() }
        publishAvailability(null)
        composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
        composeRule.onNode(hasText("OpenAI") and SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription)).performClick()
        composeRule.onNode(hasText(nativeString("Default")) and hasClickAction()).performClick()
        composeRule.waitUntil { admitted.size == 1 }
        composeRule.onNode(isDialog()).assertDoesNotExist()
        assertFalse(release.isCompleted)
        composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
        composeRule.onNodeWithContentDescription(nativeString("Search models")).assertIsDisplayed()
        composeRule.runOnUiThread {
          runBlocking {
            sheetFeatures.publish(listOf(testFold(Rect(0, 0, 800, 800))))
            sheetFeatures.publish(emptyList())
          }
        }
        composeRule.waitForIdle()
        composeRule.onNode(isDialog()).assertDoesNotExist()
        composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
        composeRule.onNodeWithContentDescription(nativeString("Search models")).assertIsDisplayed()
        val fresh = checkNotNull(ShadowDialog.getLatestDialog())
        composeRule.runOnIdle { release.complete(Unit) }
        composeRule.waitUntil { composeRule.runOnIdle { originalSession !in model.chatPendingSessionSettingsKeys.value } }
        assertTrue("Business completion must not close the new selector", fresh.isShowing)
        assertEquals(1, admitted.size)
        val (gateway, payload) = admitted.single()
        assertEquals("A named row pins that model independently of its default badge", JsonPrimitive("openai/gpt-5.2"), payload["model"])
        assertEquals(originalOwner.gatewayStableId, gateway)
        assertEquals(JsonPrimitive(originalSession), payload["key"])
        assertEquals(JsonPrimitive(originalOwner.agentId), payload["agentId"])
        composeRule.onNode(hasText("OpenAI") and SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription)).performClick()
        composeRule.onNode(hasText("GPT-5.2") and hasText(nativeString("Default")) and hasClickAction()).assertIsDisplayed()
        composeRule.onNodeWithText(nativeString("Default model")).performScrollTo().performClick()
        composeRule.waitUntil { admitted.size == 2 }
        assertEquals("Only the separate default action clears the override", kotlinx.serialization.json.JsonNull, admitted.last().second["model"])
      }
    } finally {
      requestField.set(controller, originalRequest)
    }
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun modelBackDuringUnplacedPaneChangeRetiresOpeningAndAllowsReopen() {
    showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp })
    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    composeRule.onNodeWithText(nativeString("Default model")).assertIsDisplayed()
    val old = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    composeRule.mainClock.autoAdvance = false
    composeRule.runOnUiThread {
      runBlocking { sheetFeatures.publish(listOf(testFold(Rect(390, 0, 410, 800)))) }
      // Both panes are usable, but A's previous placement is no longer authoritative.
      old.onBackPressedDispatcher.onBackPressed()
    }
    composeRule.mainClock.autoAdvance = true
    composeRule.waitForIdle()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNodeWithContentDescription(nativeString("Model")).performClick()
    composeRule.onNodeWithText(nativeString("Default model")).assertIsDisplayed()
    val fresh = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    assertNotSame(old.window, fresh.window)
    composeRule.runOnIdle { fresh.onBackPressedDispatcher.onBackPressed() }
    composeRule.onNode(isDialog()).assertDoesNotExist()
  }

  @Test
  @Config(qualifiers = "w800dp-h800dp-mdpi")
  fun contextOpeningWithExistingImeKeepsDraftSelectionAndNativeBack() {
    showChat(viewportWidth = 720.dp, viewportHeight = { 720.dp }, useChatShell = true)
    val editor = composerEditor()
    editor.performClick().performTextReplacement("IME before selector")
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(3, 6, false)) }
    val editorId = editor.fetchSemanticsNode().id
    applyChatImeInsets()
    openContextPicker()
    composeRule.onNodeWithText(nativeString("Latest run tokens").uppercase()).performScrollTo().assertIsDisplayed()
    val dialog = checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog
    composeRule.runOnIdle {
      ViewCompat.dispatchApplyWindowInsets(
        checkNotNull(dialog.window).decorView,
        WindowInsetsCompat
          .Builder()
          .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 220))
          .setVisible(WindowInsetsCompat.Type.ime(), true)
          .build(),
      )
    }
    composeRule.onNodeWithText("\$0.0015").performScrollTo().assertIsDisplayed()
    composeRule.runOnIdle { dialog.onBackPressedDispatcher.onBackPressed() }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    editor.assertTextEquals("IME before selector")
    assertEquals(editorId, editor.fetchSemanticsNode().id)
    assertEquals(TextRange(3, 6), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
  }

  @Test
  fun contextMenuRetiresAcrossSessionAndGatewayChangesWithoutSendingDraft() {
    val gatewayId = AndroidScreenshotFixture.gatewayId
    val otherGatewayId = "context-other-gateway"
    for (id in listOf(gatewayId, otherGatewayId)) {
      prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = id, kind = GatewayRegistryEntryKind.MANUAL, name = "Context fixture"))
    }
    prefs.gatewayRegistry.setActive(gatewayId)
    val model = showChat()
    val originalOwner = model.captureChatShareOwner()
    composerEditor().performTextReplacement("Keep this context draft")
    withChatSendRequests { sent ->
      for (switchGateway in listOf(false, true)) {
        val owner = model.captureChatShareOwner()
        val item = openContextMenu()
        if (switchGateway) {
          val staleAction = checkNotNull(item.fetchSemanticsNode().config[SemanticsActions.OnClick].action)
          composeRule.mainClock.autoAdvance = false
          composeRule.runOnUiThread {
            prefs.gatewayRegistry.setActive(otherGatewayId)
            assertFalse(model.isCurrentChatComposerOwner(owner))
            // Deliver the queued click before Compose detaches the old menu row.
            staleAction()
          }
          composeRule.mainClock.autoAdvance = true
        } else {
          composeRule.runOnIdle {
            val other = model.chatSessions.value.first { it.key != owner.sessionKey }
            model.switchChatSession(other.key, other.ownerAgentId)
          }
        }
        composeRule.waitUntil { !model.isCurrentChatComposerOwner(owner) }
        composeRule.waitForIdle()
        composeRule.onNodeWithText(nativeString("Context")).assertDoesNotExist()
        composeRule.onNode(isDialog()).assertDoesNotExist()
        assertEquals("Keep this context draft", model.chatComposerState.textDrafts[originalOwner])
        assertTrue(sent.isEmpty())
      }
    }
  }

  private class SheetFeatures : Flow<WindowLayoutInfo> {
    private val collectors = mutableSetOf<FlowCollector<WindowLayoutInfo>>()
    var deliveries = 0
      private set
    private var latest = WindowLayoutInfo(emptyList())

    override suspend fun collect(collector: FlowCollector<WindowLayoutInfo>) {
      collectors.add(collector)
      try {
        collector.emit(latest)
        awaitCancellation()
      } finally {
        collectors.remove(collector)
      }
    }

    suspend fun publish(features: List<DisplayFeature>) {
      latest = WindowLayoutInfo(features)
      check(collectors.isNotEmpty())
      collectors.toList().forEach { it.emit(latest) }
      deliveries++
    }
  }

  @Test
  fun lockedModelPickerExplainsNativeOwnershipAndKeepsOtherControlsAvailable() {
    showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp })
    val sessionKey = controller.sessionKey.value
    val model = composeRule.onNodeWithContentDescription(nativeString("Model"))
    val defaultModel = hasText(nativeString("Default model")) and hasClickAction()

    for ((runtimeId, label) in listOf("codex" to nativeString("Native Codex model"), "other" to nativeString("Locked session model"))) {
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"$sessionKey","agentId":"main","phase":"message","session":{"key":"$sessionKey","sessionId":"native-model-session","modelSelectionLocked":true,"agentRuntime":{"id":"$runtimeId","source":"session"}}}""",
        )
      }
      model.assertTextEquals(label).assertIsEnabled().performClick()
      composeRule.onNodeWithText(nativeString("Model selection is locked for this session.")).assertIsDisplayed()
      composeRule.onNodeWithContentDescription(nativeString("Providers")).assertDoesNotExist()
      composeRule.onNode(defaultModel).assertDoesNotExist()
      composeRule.onNode(hasText("GPT-5.2") and hasClickAction()).assertDoesNotExist()
      composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { dismiss -> assertTrue(dismiss()) }
      composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
      composeRule.onNodeWithContentDescription(nativeString("Permissions")).assertIsEnabled().performClick()
      composeRule.onNodeWithText(nativeString("Back")).performClick()
      openContextPicker()
      composeRule.onNodeWithText(nativeString("Latest run tokens").uppercase()).assertIsDisplayed()
      composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { assertTrue(it()) }
      composeRule.onNodeWithContentDescription(nativeString("Thinking")).assertIsEnabled()

      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"$sessionKey","agentId":"main","phase":"message","session":{"key":"$sessionKey","thinkingLevel":"high"}}""",
        )
      }
      model.assertTextEquals(label)
    }

    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"sessionKey":"$sessionKey","agentId":"main","phase":"message","session":{"key":"$sessionKey","modelSelectionLocked":false}}""",
      )
    }
    model.assertTextEquals("GPT-5.2").performClick()
    composeRule.onNode(defaultModel).assertIsEnabled()
  }

  @Test
  fun lockedParentDisablesNewChatInWorktreeUntilUnlocked() {
    showChat(viewportHeight = { 640.dp })
    val sessionKey = controller.sessionKey.value
    composeRule.runOnIdle {
      @Suppress("UNCHECKED_CAST")
      val agents =
        NodeRuntime::class.java
          .getDeclaredField("_gatewayAgents")
          .apply { isAccessible = true }
          .get(runtime) as MutableStateFlow<List<GatewayAgentSummary>>
      agents.value = agents.value.map { it.copy(workspaceGit = true) }
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$sessionKey","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
      )
    }
    composeRule.onNodeWithContentDescription(nativeString("Chat actions")).performClick()
    val label = app.getString(R.string.new_chat_in_worktree)
    val newChat = composeRule.onNodeWithText(label)
    newChat.assertIsDisplayed().assertIsEnabled()
    assertEquals(
      composeRule.onNodeWithText(nativeString("Dashboard"), useUnmergedTree = true).getUnclippedBoundsInRoot().left,
      composeRule.onNodeWithText(label, useUnmergedTree = true).getUnclippedBoundsInRoot().left,
    )

    for (locked in listOf(true, false)) {
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"sessionKey":"$sessionKey","agentId":"main","phase":"message","session":{"key":"$sessionKey","modelSelectionLocked":$locked}}""",
        )
      }
      if (locked) newChat.assertIsNotEnabled() else newChat.assertIsEnabled()
    }
  }

  @Test
  fun pickerImportKeepsSendDisabledUntilCaptionAndAttachmentAreReady() {
    val caption = "Caption for the picked note"
    withDeferredPickerAttachment(caption) { model, attachment, release ->
      val owner = model.captureChatShareOwner()
      val editor = composerEditor()
      editor.assertTextEquals(caption)
      composeRule.onNodeWithText(nativeString("Preparing attachments…")).assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsNotEnabled()
      composeRule.runOnIdle {
        assertEquals(ChatComposerSendStartResult.Unavailable, model.chatComposerState.beginSend(owner).result)
      }

      release.complete(attachment)
      composeRule.waitUntil {
        composeRule.runOnIdle { model.chatComposerState.attachments.value[owner] == listOf(attachment) }
      }
      composeRule.onNodeWithText(attachment.fileName).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Preparing attachments…")).assertDoesNotExist()
      editor.assertTextEquals(caption)
      composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsEnabled()
      composeRule.runOnIdle {
        val request = requireNotNull(model.chatComposerState.beginSend(owner).request)
        try {
          assertEquals(caption, request.message)
          assertEquals(listOf(attachment), request.attachments)
        } finally {
          model.chatComposerState.completeSend(request, accepted = false)
        }
      }
    }
  }

  @Test
  fun pickedDocumentReadFailureKeepsCaptionAndReportsAnAttachmentFailure() {
    val caption = "Keep this caption if the document is unavailable"
    withDeferredPickerAttachment(caption) { model, attachment, release ->
      val owner = model.captureChatShareOwner()
      release.completeExceptionally(IOException("Synthetic document temporarily unavailable"))
      composeRule.waitUntil {
        composeRule.runOnIdle { owner in model.chatComposerState.attachmentNotices.value }
      }
      composeRule.onNodeWithText(nativeString("Could not stage an attachment for sending.")).assertIsDisplayed()
      composeRule.onNodeWithText(attachment.fileName).assertDoesNotExist()
      composerEditor().assertTextEquals(caption)
      composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsEnabled()
    }
  }

  @Test
  fun filesPickerExplainsRejectedTypeAndKeepsTheDraftForTheNextPick() {
    val model = showChatForDocumentImport()
    val owner = model.captureChatShareOwner()
    val existing = PendingAttachment("existing", "existing.pdf", "application/pdf", "YQ==")
    val caption = "Keep this draft"
    val directory = File(app.cacheDir, "chat-files").apply { mkdirs() }
    val rejected = File.createTempFile("notes-", ".txt", directory)
    val supported = File.createTempFile("sheet-", ".csv", directory)
    val documentUri = registerComposerDocuments("ai.openclaw.test.picker-documents", listOf(rejected, supported))
    val warning = nativeString("Unsupported file type. Choose an image, audio file, video, PDF, DOCX, XLSX, PPTX, CSV, or Markdown file.")

    try {
      supported.writeText("a,b")
      composerEditor().performTextReplacement(caption)
      composeRule.runOnIdle { model.chatComposerState.addAttachments(owner, listOf(existing)) }
      pickComposerDocument(null)
      composeRule.onNodeWithText(warning).assertDoesNotExist()
      pickComposerDocument(documentUri(rejected))
      composeRule.waitUntil { model.chatComposerState.attachmentNotices.value[owner] == setOf(ChatComposerAttachmentNotice.UnsupportedType) }
      composeRule.onNodeWithText(warning).assertIsDisplayed()
      composerEditor().assertTextEquals(caption)
      assertEquals(listOf(existing), model.chatComposerState.attachments.value[owner])
      composeRule.onNodeWithContentDescription(nativeString("Dismiss attachment warning")).performClick()
      composeRule.onNodeWithText(warning).assertDoesNotExist()
      pickComposerDocument(documentUri(supported))
      composeRule.waitUntil {
        model.chatComposerState.attachments.value[owner]
          ?.size == 2
      }
      composeRule.onNodeWithText(supported.name).assertIsDisplayed()
      composerEditor().assertTextEquals(caption)
      composeRule.runOnIdle {
        val request = requireNotNull(model.chatComposerState.beginSend(owner).request)
        try {
          assertEquals(caption, request.message)
          assertEquals(listOf(existing.fileName, supported.name), request.attachments.map { it.fileName })
          assertEquals("text/csv", request.attachments.last().mimeType)
        } finally {
          model.chatComposerState.completeSend(request, accepted = false)
        }
      }
    } finally {
      rejected.delete()
      supported.delete()
    }
  }

  @Test
  fun pickerAndShareReportUnreadableFileNameWithoutMislabelingUnsupportedFiles() {
    val model = showChatForDocumentImport()
    val owner = model.captureChatShareOwner()
    val directory =
      java.nio.file.Files
        .createTempDirectory(app.cacheDir.toPath(), "metadata-failure-")
        .toFile()
    try {
      val pdf = File(directory, "report.pdf").apply { writeBytes(syntheticPdf()) }
      val text = File(directory, "note.txt").apply { writeText("not a supported document") }
      val csv = File(directory, "readable.csv").apply { writeText("a,b") }
      val unnamed = File(directory, "unnamed.pdf")
      val blank = File(directory, "blank.pdf")
      val oversized = File(directory, "oversized.pdf")
      RandomAccessFile(oversized, "rw").use { it.setLength(chatComposerAttachmentDecodedByteLimit("application/pdf") + 1) }
      val uri =
        registerComposerDocuments(
          "ai.openclaw.test.metadata-failure",
          listOf(pdf, text, csv, unnamed, blank, oversized),
          displayName = { file ->
            when (file) {
              pdf -> throw SecurityException("name not accessible")
              unnamed -> null
              blank -> "  "
              else -> file.name
            }
          },
          mimeType = { "application/octet-stream" },
        )
      val readWarning = nativeString("Could not read the file name to determine its type. Select the file again.")
      val unsupported = nativeString("Unsupported file type. Choose an image, audio file, video, PDF, DOCX, XLSX, PPTX, CSV, or Markdown file.")

      val other = nativeString("Other files could not be added. Check file size limits and try adding them one at a time.")

      fun expectWarning(
        message: String,
        dismiss: Boolean = true,
      ) {
        composeRule.waitUntil { composeRule.onAllNodesWithText(message).fetchSemanticsNodes().isNotEmpty() }
        composeRule.onNodeWithText(message).assertIsDisplayed()
        if (dismiss) {
          composeRule.onNodeWithContentDescription(nativeString("Dismiss attachment warning")).performClick()
          composeRule.onNodeWithText(message).assertDoesNotExist()
        }
      }

      fun share(vararg files: File) {
        val intent =
          Intent(Intent.ACTION_SEND_MULTIPLE)
            .setType("application/octet-stream")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(files.map(uri)))
        composeRule.runOnIdle { assertTrue(model.handleShareLaunchIntent(intent)) }
      }

      for (unreadable in listOf(pdf, unnamed, blank)) {
        pickComposerDocument(uri(unreadable))
        expectWarning(readWarning)
      }
      pickComposerDocument(uri(text))
      expectWarning(unsupported)
      share(pdf, csv)
      expectWarning(readWarning)
      val admitted = requireNotNull(model.chatComposerState.attachments.value[owner]).single()
      assertEquals("readable.csv", admitted.fileName)
      assertEquals("text/csv", admitted.mimeType)
      assertEquals("YSxi", admitted.base64)
      share(text)
      expectWarning(unsupported)
      share(pdf, text)
      expectWarning("$unsupported $readWarning")
      share(unnamed, blank)
      expectWarning(readWarning)
      share(unnamed, blank, text)
      expectWarning("$unsupported $readWarning")
      for (unreadable in listOf(blank, pdf)) {
        share(oversized, unreadable)
        expectWarning("$readWarning $other")
      }
      share(text, oversized, pdf)
      expectWarning("$unsupported $readWarning $other")
      share(text, oversized)
      expectWarning("$unsupported $other", dismiss = false)
      pickComposerDocument(uri(unnamed))
      expectWarning("$unsupported $readWarning $other")
      assertEquals(listOf(admitted), model.chatComposerState.attachments.value[owner])
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun galleryStopsAfterEightAttemptsAndReportsAnOverlongPickerResult() {
    val model = showChatForDocumentImport()
    val owner = model.captureChatShareOwner()
    val attempted = ConcurrentLinkedQueue<File>()
    val files = (1..8).map { File(app.cacheDir, "unsupported-$it.txt") } + File(app.cacheDir, "overflow.mp4")
    val uri =
      registerComposerDocuments("ai.openclaw.test.overlong-gallery", files) { file ->
        attempted.add(file)
        if (file.extension == "txt") "text/plain" else "video/mp4"
      }

    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    composeRule.onNode(hasText(nativeString("Gallery")) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
    val request = checkNotNull(shadowOf(chatActivity).nextStartedActivityForResult)
    val data =
      Intent().apply {
        clipData =
          ClipData.newRawUri("selection", uri(files.first())).apply {
            files.drop(1).forEach { addItem(ClipData.Item(uri(it))) }
          }
      }
    composeRule.runOnIdle {
      assertTrue((chatActivity as ComponentActivity).activityResultRegistry.dispatchResult(request.requestCode, Activity.RESULT_OK, data))
    }
    composeRule.waitUntil { composeRule.runOnIdle { owner in model.chatComposerState.attachmentNotices.value } }

    assertEquals(files.take(8), attempted.toList())
    assertTrue(
      model.chatComposerState.attachments.value[owner]
        .isNullOrEmpty(),
    )
    val unsupported = nativeString("Unsupported file type. Choose an image, audio file, video, PDF, DOCX, XLSX, PPTX, CSV, or Markdown file.")
    composeRule.onNodeWithText("$unsupported " + nativeString("Other files could not be added. Check file size limits and try adding them one at a time.")).assertIsDisplayed()
  }

  @Test
  fun multiDocumentSharesExplainMixedOmissionsAndRecoverWithTwoCsvFiles() {
    val model = showChatForDocumentImport()
    val owner = model.captureChatShareOwner()
    val directory =
      java.nio.file.Files
        .createTempDirectory(app.cacheDir.toPath(), "shared-documents-")
        .toFile()
    try {
      val alias = "text/comma-separated-values"
      val first = File(directory, "first.csv").apply { writeText("1,2") }
      val second = File(directory, "second.csv").apply { writeText("3,4") }
      val text = File(directory, "note.txt").apply { writeText("keep") }
      val pdf = File(directory, "report.pdf")
      RandomAccessFile(pdf, "rw").use { it.setLength(chatComposerAttachmentDecodedByteLimit("application/pdf") + 1) }
      val documentUri =
        registerComposerDocuments("ai.openclaw.test.shared-documents", listOf(first, second, text, pdf)) { file ->
          if (file.extension == "csv") alias else MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension)
        }

      fun share(
        type: String,
        vararg files: File,
      ): Intent =
        Intent(Intent.ACTION_SEND_MULTIPLE)
          .setType(type)
          .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(files.map(documentUri)))

      fun offersOpenClaw(intent: Intent): Boolean =
        app.packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY).any {
          it.activityInfo.packageName == app.packageName && it.activityInfo.name == MainActivity::class.java.name
        }

      val csvShare = share(alias, first, second)
      assertTrue(offersOpenClaw(csvShare))
      assertTrue(offersOpenClaw(share("text/x-csv")))
      assertTrue(offersOpenClaw(share("text/x-markdown")))
      assertFalse(offersOpenClaw(share("application/json")))
      assertFalse(offersOpenClaw(share("text/plain")))

      val caption = "Keep this draft"
      val existing = PendingAttachment("existing", "existing.pdf", "application/pdf", "YQ==")
      composerEditor().performTextReplacement(caption)
      composeRule.runOnIdle {
        model.chatComposerState.addAttachments(owner, listOf(existing))
        assertTrue(model.handleShareLaunchIntent(share("*/*", text, pdf)))
      }
      val warning =
        nativeString("Unsupported file type. Choose an image, audio file, video, PDF, DOCX, XLSX, PPTX, CSV, or Markdown file.") +
          " " + nativeString("Other files could not be added. Check file size limits and try adding them one at a time.")
      composeRule.waitUntil {
        composeRule.runOnIdle { model.chatComposerState.attachmentNotices.value[owner] == setOf(ChatComposerAttachmentNotice.UnsupportedType, ChatComposerAttachmentNotice.Attachment) }
      }
      composeRule.onNodeWithText(warning).assertIsDisplayed()
      composerEditor().assertTextEquals(caption)
      assertEquals(listOf(existing), model.chatComposerState.attachments.value[owner])

      composeRule.onNodeWithContentDescription(nativeString("Dismiss attachment warning")).performClick()
      composeRule.onNodeWithText(warning).assertDoesNotExist()
      composeRule.runOnIdle { assertTrue(model.handleShareLaunchIntent(csvShare)) }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatComposerState.attachments.value[owner]
            .orEmpty()
            .size == 3
        }
      }
      val staged = requireNotNull(model.chatComposerState.attachments.value[owner])
      assertEquals(existing, staged.first())
      assertEquals(listOf("first.csv", "second.csv"), staged.drop(1).map { it.fileName })
      assertEquals(listOf("text/csv", "text/csv"), staged.drop(1).map { it.mimeType })
      assertEquals(listOf("MSwy", "Myw0"), staged.drop(1).map { it.base64 })
      composerEditor().assertTextEquals(caption)
      composeRule.onNodeWithText(warning).assertDoesNotExist()
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun attachmentMenuDoesNotRestoreWhileDraftAndExplicitReopeningRemainUsable() {
    val restoration = StateRestorationTester(composeRule)
    showChat(viewportHeight = { 640.dp }, restorationTester = restoration)
    val editor = composerEditor()
    editor.performTextInput("retained menu draft")
    editor.performSemanticsAction(SemanticsActions.SetSelection) { assertTrue(it(4, 4, false)) }
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    composeRule.onNode(isDialog()).assertIsDisplayed()
    val rows =
      listOf("Camera", "Gallery", "Files", "Location", "Permissions").map { label ->
        composeRule
          .onNode(hasText(nativeString(label)) and hasClickAction() and hasAnyAncestor(isDialog()))
          .assertIsDisplayed()
          .assertIsEnabled()
          .getUnclippedBoundsInRoot()
      }
    rows.zipWithNext().forEach { (first, second) ->
      assertTrue("Attachment actions form nonoverlapping vertical rows", first.bottom <= second.top)
      assertEquals("Attachment rows share their left edge", first.left.value, second.left.value, 1f)
      assertEquals("Attachment rows share their right edge", first.right.value, second.right.value, 1f)
    }
    rows.forEach { row ->
      assertTrue("Every attachment row retains a complete touch target", row.right - row.left >= 48.dp && row.bottom - row.top >= 48.dp)
    }
    composeRule.onNode(hasText(nativeString("Videos")) and hasAnyAncestor(isDialog())).assertDoesNotExist()
    composeRule.onNode(hasText(nativeString("Location")) and hasClickAction()).performClick()
    composeRule.onNodeWithText(nativeString("Add your current location to the draft. Review it before sending.")).assertIsDisplayed()
    composeRule
      .onNodeWithText(nativeString("Use current location"))
      .assertIsDisplayed()
      .assertIsEnabled()
      .assertHasClickAction()
    composeRule.onNodeWithText(nativeString("Gallery")).assertDoesNotExist()
    editor.assertTextEquals("retained menu draft")
    assertEquals(TextRange(4), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
    composeRule.onNodeWithText(nativeString("Back")).performClick()
    composeRule.onNode(hasText(nativeString("Gallery")) and hasClickAction()).assertIsDisplayed()
    composeRule.onNodeWithText(nativeString("Use current location")).assertDoesNotExist()
    restoration.emulateSavedInstanceStateRestore()
    composeRule.waitForIdle()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    editor.assertTextEquals("retained menu draft")
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    for (label in listOf("Camera", "Gallery", "Files", "Location", "Permissions")) {
      composeRule.onNode(hasText(nativeString(label)) and hasClickAction() and hasAnyAncestor(isDialog())).assertIsDisplayed()
    }
    composeRule.onNode(hasText(nativeString("Location")) and hasClickAction()).performClick()
    composeRule.runOnIdle {
      (checkNotNull(ShadowDialog.getLatestDialog()) as ComponentDialog).onBackPressedDispatcher.onBackPressed()
    }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    editor.assertTextEquals("retained menu draft")
  }

  @Test
  fun narrowComposerKeepsModelNamesOnOneLineWithLargeTextAndContextUsage() {
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("fr"))
    val fontScale = mutableStateOf(1f)
    val viewModel = showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp }, fontScale = { fontScale.value }, talkActive = true)
    val requestField = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalRequest = requestField.get(controller) as suspend (String, String, String?) -> String
    val modelLabel = AtomicReference("GPT-5.6 Sol")
    val catalogRequests = ConcurrentLinkedQueue<Pair<String, Job>>()
    val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
      val requestedLabel = modelLabel.get()
      if (method == "models.list") catalogRequests.add(requestedLabel to currentCoroutineContext().job)
      val response = originalRequest(gatewayId, method, params)
      if (method == "models.list") {
        val metadata = Json.parseToJsonElement(response).jsonObject
        val models =
          metadata.getValue("models").jsonArray.map { model ->
            JsonObject(model.jsonObject + ("name" to JsonPrimitive(requestedLabel)))
          }
        JsonObject(metadata + ("models" to JsonArray(models))).toString()
      } else {
        response
      }
    }
    requestField.set(controller, request)
    try {
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "sessions.changed",
          """{"reason":"patch","session":{"key":"${AndroidScreenshotFixture.mainSessionKey}","totalTokens":24000,"totalTokensFresh":true,"contextTokens":200000}}""",
        )
      }
      composeRule.onNodeWithContentDescription(nativeString("Context")).assertDoesNotExist()
      openContextPicker()
      composeRule.onNodeWithText("24k / 200k · 12%").assertIsDisplayed()
      composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { assertTrue(it()) }
      val longName = "A very long model display name for a narrow screen"
      listOf(1f, 1.5f).forEach { scale ->
        composeRule.runOnIdle { fontScale.value = scale }
        listOf("Claude Opus 4.6", "GPT-5.6 Sol", "GPT-5.2", longName).forEach { name ->
          val previousRequests = catalogRequests.size
          composeRule.runOnIdle {
            modelLabel.set(name)
            controller.handleGatewayEvent("chat.metadata.changed", "{}")
          }
          // Metadata refresh runs on IO; its job and Main's bridge must settle before layout assertions.
          val catalogRefresh =
            object : IdlingResource {
              override val isIdleNow: Boolean
                get() {
                  val requests = catalogRequests.drop(previousRequests).filter { it.first == name }
                  return requests.isNotEmpty() && requests.all { it.second.isCompleted } &&
                    viewModel.chatModelCatalog.value.any { it.name == name }
                }

              override fun getDiagnosticMessageIfBusy(): String =
                "Catalog label=$name requests=${catalogRequests.size - previousRequests} " +
                  "published=${viewModel.chatModelCatalog.value.map { it.name }}"
            }
          composeRule.registerIdlingResource(catalogRefresh)
          try {
            composeRule.waitForIdle()
          } finally {
            composeRule.unregisterIdlingResource(catalogRefresh)
          }
          composeRule
            .onAllNodes(hasContentDescription(nativeString("Model")) and hasText(name))
            .assertCountEquals(1)
          assertComposerControlsVisible(talkActive = true, modelLabel = name)
          val label = composeRule.onNodeWithText(name, useUnmergedTree = true).assertIsDisplayed()
          val layouts = mutableListOf<TextLayoutResult>()
          label.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
          val layout = layouts.single()
          assertEquals("Model labels must stay on one line: $name", 1, layout.lineCount)
          assertTrue("The model label must not be clipped vertically", layout.multiParagraph.height <= layout.size.height)
          if (name == longName) {
            assertTrue("Long model names must show an ellipsis", layout.isLineEllipsized(0))
          }
        }
      }
    } finally {
      requestField.set(controller, originalRequest)
    }
  }

  @Test
  fun textDraftKeepsDisabledSendWhileAnotherAdmissionIsPending() {
    assertDraftKeepsDisabledSendWhileAdmissionIsPending(text = "Still writing the next message")
  }

  @Test
  fun attachmentOnlyDraftKeepsDisabledSendWhileAnotherAdmissionIsPending() {
    assertDraftKeepsDisabledSendWhileAdmissionIsPending(
      attachment = PendingAttachment(id = "note", fileName = "note.txt", mimeType = "text/plain", base64 = "SGVsbG8="),
    )
  }

  @Test
  @Config(qualifiers = "w360dp-h800dp-mdpi")
  fun longAttachmentKeepsRemoveTargetInsideComposerAcrossWidthAndFontScale() {
    val width = mutableStateOf(320.dp)
    val fontScale = mutableStateOf(2f)
    val viewModel =
      showChat(
        viewportHeight = { 640.dp },
        currentViewportWidth = { width.value },
        fontScale = { fontScale.value },
      )
    val owner = viewModel.captureChatShareOwner()
    val attachment =
      PendingAttachment(
        id = "long-document",
        fileName = "release-notes-".repeat(30) + ".txt",
        mimeType = "text/plain",
        base64 = "SGVsbG8=",
      )
    composeRule.runOnIdle { viewModel.chatComposerState.addAttachments(owner, listOf(attachment)) }
    for (viewportWidth in listOf(320.dp, 360.dp)) {
      for (scale in listOf(2f, 1f)) {
        composeRule.runOnIdle {
          width.value = viewportWidth
          fontScale.value = scale
        }
        captureComposerProof("long-attachment-${viewportWidth.value.toInt()}-$scale")
        val composer = composeRule.onNodeWithTag("chat-composer-surface").getUnclippedBoundsInRoot()
        val remove = composeRule.onNodeWithContentDescription(nativeString("Remove attachment"))
        val target = remove.assertIsDisplayed().assertHasClickAction().getUnclippedBoundsInRoot()
        assertTrue("The complete remove target must fit without horizontal scrolling: $target in $composer", target.left >= composer.left && target.right <= composer.right)
        assertEquals(48f, (target.right - target.left).value, 0.5f)
        assertEquals(48f, (target.bottom - target.top).value, 0.5f)
        val layouts = mutableListOf<TextLayoutResult>()
        composeRule.onNodeWithText(attachment.fileName).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
        assertTrue("A long filename must ellipsize inside the remaining chip width", layouts.single().isLineEllipsized(0))
        assertCompactComposerCircle(remove)
      }
    }
    // Tap outside the painted circle but inside the full target.
    composeRule.onNodeWithContentDescription(nativeString("Remove attachment")).performTouchInput {
      click(Offset(this.width / 2f, 2f))
    }
    composeRule.onNodeWithText(attachment.fileName).assertDoesNotExist()
    composeRule.runOnIdle {
      val remaining = viewModel.chatComposerState.attachments.value[owner]
      assertTrue(remaining.isNullOrEmpty())
    }
  }

  @Test
  @Config(qualifiers = "w360dp-h800dp-mdpi")
  fun cameraCapturesAndMixedGalleryPreserveDraftWithoutSending() {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val permissionWasGranted = app.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    val model = showChat(viewportHeight = { 720.dp })
    val owner = model.captureChatShareOwner()
    val photoBytes = Base64.getDecoder().decode(syntheticLargeChatPhotoBase64())
    // The native result boundary stages these bytes; playable-video decoding is a separate contract.
    val videoBytes = "synthetic camera video payload".toByteArray()
    val messages = model.chatMessages.value
    val outbox = model.chatOutboxItems.value
    val caption = "Review this camera attachment"
    val files = mutableListOf<File>()
    val editor = composerEditor()

    fun openCamera() {
      composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
      composeRule.onNode(hasText(nativeString("Camera")) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
    }
    try {
      shadowOf(app).denyPermissions(Manifest.permission.CAMERA)
      editor.performTextReplacement(caption)
      openCamera()
      val permissionRequest = checkNotNull(shadowOf(chatActivity).lastRequestedPermission)
      assertEquals(listOf(Manifest.permission.CAMERA), permissionRequest.requestedPermissions.toList())
      val permissionActivity = checkNotNull(shadowOf(chatActivity).nextStartedActivityForResult)
      assertEquals("android.content.pm.action.REQUEST_PERMISSIONS", permissionActivity.intent.action)
      assertEquals(permissionRequest.requestCode, permissionActivity.requestCode)
      composeRule.runOnIdle {
        chatActivity.onRequestPermissionsResult(permissionRequest.requestCode, permissionRequest.requestedPermissions, intArrayOf(PackageManager.PERMISSION_DENIED))
      }
      composeRule.onNodeWithText(nativeString("Permission required")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Cancel")).performClick()
      editor.assertTextEquals(caption)
      assertFalse(model.chatComposerState.hasPendingGatewaySwitchWork(owner))

      shadowOf(app).grantPermissions(Manifest.permission.CAMERA)
      for ((mode, outcome) in listOf("Photos" to "cancelled", "Photos" to "revoked", "Photos" to "captured", "Video" to "captured")) {
        editor.performTextReplacement(caption)
        openCamera()
        val request = checkNotNull(shadowOf(chatActivity).nextStartedActivityForResult)
        assertEquals(ChatCameraActivity::class.java.name, checkNotNull(request.intent.component).className)
        composeRule.onNode(isDialog()).assertDoesNotExist()
        val captureId = checkNotNull(request.intent.getStringExtra(ChatCameraActivity.EXTRA_CAPTURE_ID))
        assertEquals(captureId, UUID.fromString(captureId).toString())
        val directory = File(app.cacheDir, "chat-camera/$captureId")
        assertTrue("A single tap opens the camera with its own output directory", directory.isDirectory)
        val file = File.createTempFile("capture-", if (mode == "Photos") ".jpg" else ".mp4", directory)
        val uri = FileProvider.getUriForFile(app, "${app.packageName}.fileprovider", file)
        files += directory
        checkNotNull(app.contentResolver.openOutputStream(uri)).use { it.write(if (mode == "Photos") photoBytes else videoBytes) }
        if (outcome == "revoked") {
          composeRule.runOnIdle { runBlocking { model.clearChatComposerGateway(checkNotNull(owner.gatewayStableId)) } }
          editor.performTextReplacement(caption)
        }
        composeRule.runOnIdle {
          assertTrue(
            (chatActivity as ComponentActivity).activityResultRegistry.dispatchResult(
              request.requestCode,
              if (outcome == "cancelled") Activity.RESULT_CANCELED else Activity.RESULT_OK,
              Intent().setData(uri),
            ),
          )
        }
        // Camera import and its directory cleanup run outside Compose's idling registry.
        val cameraImport =
          object : IdlingResource {
            override val isIdleNow: Boolean
              get() = !directory.exists() && !model.chatComposerState.hasPendingImport(owner)

            override fun getDiagnosticMessageIfBusy(): String =
              "Camera $mode/$outcome directoryExists=${directory.exists()} " +
                "pendingImport=${model.chatComposerState.hasPendingImport(owner)}"
          }
        composeRule.registerIdlingResource(cameraImport)
        try {
          composeRule.waitForIdle()
        } finally {
          composeRule.unregisterIdlingResource(cameraImport)
        }
        assertFalse("Camera import removes its temporary capture directory", directory.exists())
        assertFalse("Camera import releases its pending-import gate", model.chatComposerState.hasPendingImport(owner))
        editor.assertTextEquals(caption)
        assertFalse("Camera completion releases its media lease", model.chatComposerState.hasPendingGatewaySwitchWork(owner))
        if (outcome != "captured") {
          assertTrue(
            "Cancelled or revoked camera results cannot attach a photo",
            model.chatComposerState.attachments.value[owner]
              .isNullOrEmpty(),
          )
          composeRule.onNodeWithContentDescription(nativeString("Remove attachment")).assertDoesNotExist()
        } else {
          val attachment =
            model.chatComposerState.attachments.value[owner]
              .orEmpty()
              .single()
          if (mode == "Photos") {
            assertEquals("image/jpeg", attachment.mimeType)
            composeRule.waitForIdle()
            composeRule.onAllNodesWithContentDescription("image/jpeg").assertCountEquals(0)
            imageDecodeDispatcher.scheduler.advanceUntilIdle()
            composeRule.waitForIdle()
            composeRule.onAllNodesWithContentDescription("image/jpeg").assertCountEquals(1)
            captureComposerProof("composer-photo")
            composeRule.onNodeWithContentDescription("image/jpeg").assertIsDisplayed().performClick()
            composeRule.onNodeWithContentDescription(nativeString("Close image preview")).assertIsDisplayed()
            composeRule.onNodeWithText("100%").assertIsDisplayed()
            composeRule.onNodeWithContentDescription(nativeString("Close image preview")).performClick()
          } else {
            assertEquals("video/mp4", attachment.mimeType)
            assertEquals(Base64.getEncoder().encodeToString(videoBytes), attachment.base64)
            composeRule.onNodeWithText(attachment.fileName).assertIsDisplayed()
          }
          composeRule.onNodeWithContentDescription(nativeString("Remove attachment")).performClick()
        }
      }
      composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
      composeRule.onNode(hasText(nativeString("Gallery")) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
      val gallery = checkNotNull(shadowOf(chatActivity).nextStartedActivityForResult)
      assertEquals(MediaStore.ACTION_PICK_IMAGES, gallery.intent.action)
      assertEquals("The system picker must allow both images and videos", null, gallery.intent.type)
      assertTrue("Gallery allows multiple mixed-media selections", gallery.intent.getIntExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, 1) > 1)
      composeRule.runOnIdle {
        assertTrue((chatActivity as ComponentActivity).activityResultRegistry.dispatchResult(gallery.requestCode, Activity.RESULT_CANCELED, null))
      }
      assertFalse("Cancelling Gallery releases its media lease", model.chatComposerState.hasPendingGatewaySwitchWork(owner))
      composeRule.runOnIdle {
        assertTrue(
          model.chatComposerState.attachments.value[owner]
            .isNullOrEmpty(),
        )
        assertEquals(messages, model.chatMessages.value)
        assertEquals(outbox, model.chatOutboxItems.value)
      }
      editor.assertTextEquals(caption)
    } finally {
      files.forEach { it.deleteRecursively() }
      if (permissionWasGranted) shadowOf(app).grantPermissions(Manifest.permission.CAMERA) else shadowOf(app).denyPermissions(Manifest.permission.CAMERA)
    }
  }

  private fun captureComposerProof(name: String) {
    val directory = System.getenv("OPENCLAW_CHAT_WORK_PROOF_DIR") ?: return
    val folder = File(directory)
    check(folder.isDirectory || folder.mkdirs())
    val image = composeRule.onNodeWithTag("chat-viewport").captureToImage().asAndroidBitmap()
    assertTrue("Capture the complete nonempty ChatScreen", image.width >= 320 && image.height >= 640)
    val file = File(folder, "$name.png")
    check(!file.exists())
    file.outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
  }

  private fun assertCompactComposerCircle(button: SemanticsNodeInteraction) {
    val target = button.assertIsDisplayed().assertHasClickAction().getUnclippedBoundsInRoot()
    assertEquals("Action width must remain 48dp", 48f, (target.right - target.left).value, 0.5f)
    assertEquals("Action height must remain 48dp", 48f, (target.bottom - target.top).value, 0.5f)
    val pixels = button.captureToImage().toPixelMap()
    val centerX = pixels.width / 2
    val outerY = (pixels.height * 4f / 48f).roundToInt()
    val innerY = (pixels.height * 12f / 48f).roundToInt()
    assertTrue(
      "The 32dp painted circle must leave an unpainted inset inside the 48dp target",
      pixels[centerX, outerY].toArgb() != pixels[centerX, innerY].toArgb(),
    )
    val fill = pixels[centerX, innerY].toArgb()
    val filledRows = (0 until pixels.height).filter { pixels[centerX, it].toArgb() == fill }
    val paintedHeight = (filledRows.last() - filledRows.first() + 1) * 48f / pixels.height
    assertEquals("The visible circle must remain 32dp", 32f, paintedHeight, 1f)
  }

  @Test
  fun longProgressPlanKeepsEditorAndStopVisibleAndLastStepReachable() {
    val viewModel = showChat()
    val steps = List(20) { index -> "Step ${index + 1}: verify the Android chat behavior and document the result." }
    showProgressCard(viewModel, steps)

    assertComposerControlsVisible()
    if (composeRule.onAllNodesWithContentDescription("Expand progress card").fetchSemanticsNodes().isNotEmpty()) {
      composeRule.onNodeWithContentDescription("Expand progress card").performClick()
    }
    assertComposerControlsVisible()
    composeRule.onNodeWithText(steps.last()).performScrollTo().assertIsDisplayed()
    assertComposerControlsVisible()
  }

  @Test
  fun progressCardDocksBehindIndependentComposerAndExpandsUpward() {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val viewModel = showChat()
    showProgressCard(viewModel, listOf("Inspect the Android layout", "Implement the attached panel", "Verify the result"))
    composeRule.onNodeWithContentDescription(nativeString("Paused")).assertDoesNotExist()

    val card = composeRule.onNodeWithTag("chat-progress-card", useUnmergedTree = true)
    val composer = composeRule.onNodeWithTag("chat-composer-surface")
    val editor = composerEditor()
    val collapsedCard = card.getUnclippedBoundsInRoot()
    val composerBefore = composer.getUnclippedBoundsInRoot()
    val editorBefore = editor.getUnclippedBoundsInRoot()
    composeRule.onNodeWithContentDescription(nativeString("Expand progress card")).performClick()

    val expandedCard = card.getUnclippedBoundsInRoot()
    val composerAfter = composer.getUnclippedBoundsInRoot()
    val editorAfter = editor.getUnclippedBoundsInRoot()
    val expectedUnderlap = 18.dp
    composeRule.onNodeWithContentDescription(nativeString("Paused")).assertDoesNotExist()
    assertTrue(
      "The collapsed progress card must start above the independent composer surface",
      collapsedCard.top < composerBefore.top,
    )
    assertEquals(
      "The progress card must underlap the composer by the shared dock depth",
      expectedUnderlap.value,
      (collapsedCard.bottom - composerBefore.top).value,
      0.5f,
    )
    assertEquals("Expanding progress must not move the composer top", composerBefore.top.value, composerAfter.top.value, 0.5f)
    assertEquals("Expanding progress must not move the composer bottom", composerBefore.bottom.value, composerAfter.bottom.value, 0.5f)
    assertEquals("Expanding progress must not move the editor top", editorBefore.top.value, editorAfter.top.value, 0.5f)
    assertEquals("Expanding progress must not move the editor bottom", editorBefore.bottom.value, editorAfter.bottom.value, 0.5f)
    assertEquals(
      "The attached progress edge must stay docked while its body expands upward",
      collapsedCard.bottom.value,
      expandedCard.bottom.value,
      0.5f,
    )
    assertTrue("The progress surface must expand upward", expandedCard.top < collapsedCard.top)
    assertComposerControlsVisible()

    val savedCard = viewModel.chatProgressCard.value
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
      )
    }
    assertComposerControlsVisible(primaryAction = "Start Talk")
    composeRule.onNodeWithContentDescription(nativeString("Paused")).assertIsDisplayed()
    composeRule.onNodeWithContentDescription(nativeString("Collapse progress card")).performClick()
    composeRule.onNodeWithContentDescription(nativeString("Paused")).assertIsDisplayed()
    assertEquals(savedCard, viewModel.chatProgressCard.value)

    withChatSendRequests(responseGate = CompletableDeferred()) { requests ->
      composerEditor().performTextReplacement("Start another task")
      composeRule.onNodeWithContentDescription(nativeString("Send")).performClick()
      composeRule.waitUntil {
        composeRule.runOnIdle { requests.isNotEmpty() && viewModel.pendingRunCount.value > 0 }
      }
      composeRule.onNodeWithContentDescription(nativeString("Paused")).assertDoesNotExist()
      assertEquals(savedCard, viewModel.chatProgressCard.value)
      val runId =
        requests
          .single()
          .getValue("idempotencyKey")
          .jsonPrimitive
          .content
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${controller.sessionKey.value}","runId":"$runId","seq":1,"stream":"lifecycle","data":{"phase":"start"}}""",
        )
      }
      composeRule.onNodeWithContentDescription(nativeString("Paused")).assertDoesNotExist()
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${controller.sessionKey.value}","runId":"$runId","seq":2,"stream":"lifecycle","data":{"phase":"end"}}""",
        )
      }
      composeRule.onNodeWithContentDescription(nativeString("Paused")).assertIsDisplayed()
      assertEquals(savedCard, viewModel.chatProgressCard.value)
    }
  }

  @Test
  fun progressCardRendersProgressMarkupAsANativeBar() {
    val viewModel = showChat()
    showProgressCard(
      viewModel = viewModel,
      steps = emptyList(),
      markdown =
        """
        [Test is running][status]

        <progress aria-label="Test progress" value="2" max="5"></progress>
        40%

        [status]: https://example.com/status
        """.trimIndent(),
    )

    composeRule.onNodeWithContentDescription(nativeString("Expand progress card")).performClick()

    val progress =
      composeRule
        .onNode(hasAnyAncestor(hasTestTag("chat-progress-card")) and SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo))
        .assertIsDisplayed()
        .fetchSemanticsNode()
        .config[SemanticsProperties.ProgressBarRangeInfo]
    assertEquals(0.4f, progress.current, 0.001f)
    val statusText =
      composeRule
        .onNodeWithText("Test is running")
        .assertIsDisplayed()
        .fetchSemanticsNode()
        .config[SemanticsProperties.Text]
        .single()
    val statusLink = statusText.getLinkAnnotations(0, statusText.length).single().item as LinkAnnotation.Url
    assertEquals("https://example.com/status", statusLink.url)
    composeRule.onNodeWithText("40%").assertIsDisplayed()
    composeRule
      .onNodeWithText("<progress aria-label=\"Test progress\" value=\"2\" max=\"5\"></progress>")
      .assertDoesNotExist()
  }

  @Test
  fun progressCardKeepsWarningAfterDisclosure() {
    val viewModel = showChat()
    showProgressCard(
      viewModel = viewModel,
      steps = emptyList(),
      markdown =
        """
        <progress value='2' max='5'></progress>

        <details>
        <summary>Logs</summary>
        body
        </details>Do not ship: tests are failing on Linux
        """.trimIndent(),
    )
    composeRule.onNodeWithContentDescription(nativeString("Expand progress card"), useUnmergedTree = true).performClick()

    composeRule.onNodeWithText("Do not ship: tests are failing on Linux").assertIsDisplayed()
    composeRule.onNode(hasAnyAncestor(hasTestTag("chat-progress-card")) and SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)).assertIsDisplayed()
  }

  @Test
  fun progressCardRendersAdjacentBarsWithoutLeakingMarkup() {
    val viewModel = showChat()
    showProgressCard(
      viewModel = viewModel,
      steps = emptyList(),
      markdown =
        """
        <progress aria-label='First' value='2' max='5'></progress>
        <progress aria-label='Second' value='3' max='5'></progress>
        Both checks are running
        """.trimIndent(),
    )
    composeRule.onNodeWithContentDescription(nativeString("Expand progress card")).performClick()

    composeRule.onNodeWithContentDescription("First").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Second").assertIsDisplayed()
    composeRule.onNodeWithText("Both checks are running").assertIsDisplayed()
    composeRule.onNodeWithText("<progress", substring = true).assertDoesNotExist()
  }

  @Test
  @Config(qualifiers = "w360dp-h800dp-mdpi")
  fun progressCardStaysUndecoratedWhileRecordingVoiceNote() {
    val permission = Manifest.permission.RECORD_AUDIO
    val permissionWasGranted = app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    shadowOf(app).grantPermissions(permission)
    val lifecycleOwner =
      object : LifecycleOwner {
        override val lifecycle = LifecycleRegistry(this).apply { currentState = Lifecycle.State.RESUMED }
      }
    try {
      prefs.gatewayRegistry.upsert(
        GatewayRegistryEntry(
          stableId = AndroidScreenshotFixture.gatewayId,
          kind = GatewayRegistryEntryKind.MANUAL,
          name = "Test gateway",
        ),
      )
      prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
      val viewModel = showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp }, fontScale = { 2f })
      composeRule.runOnIdle {
        viewModel.attachRuntimeUi(lifecycleOwner, app.permissionRequester)
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${AndroidScreenshotFixture.mainSessionKey}","runId":"android-screenshot-active-run","seq":1,"stream":"lifecycle","data":{"phase":"end"}}""",
        )
      }
      showProgressCard(viewModel, listOf("Keep voice-note progress independent"))
      composeRule
        .onNode(
          SemanticsMatcher("voice-note long press") { node ->
            node.config.getOrNull(SemanticsActions.OnLongClick)?.label == nativeString("Voice options")
          },
        ).performSemanticsAction(SemanticsActions.OnLongClick) { action -> action() }
      composeRule.onNodeWithText(nativeString("Dictation")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Start Talk")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Record voice note")).performClick()
      composeRule.onNodeWithContentDescription(nativeString("Cancel voice note")).assertIsDisplayed()
      captureComposerProof("voice-controls-320-2.0")
      assertCompactComposerCircle(composeRule.onNodeWithContentDescription(nativeString("Cancel voice note")))
      assertCompactComposerCircle(composeRule.onNodeWithContentDescription(nativeString("Finish voice note")))

      val pixels = composeRule.onNodeWithTag("chat-progress-card").captureToImage().toPixelMap()
      assertEquals(
        "Standalone voice-note progress must not paint the attached-surface border",
        renderedCanvasColor.toArgb(),
        pixels[pixels.width / 2, 0].toArgb(),
      )
      composeRule.onNodeWithContentDescription(nativeString("Cancel voice note")).performTouchInput {
        click(Offset(width / 2f, 2f))
      }
      composeRule.onNodeWithContentDescription(nativeString("Cancel voice note")).assertDoesNotExist()
      composerEditor().assertIsDisplayed()
    } finally {
      if (!permissionWasGranted) shadowOf(app).denyPermissions(permission)
    }
  }

  @Test
  fun pendingPermissionsKeepTheirExplanationVisibleAndDisableModeChanges() {
    showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp })
    updatePermissions("guarded", pending = false)
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    val permissions = composeRule.onNodeWithContentDescription(nativeString("Permissions"))
    permissions.assertIsEnabled().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Guarded")))

    updatePermissions("read-only", pending = true)
    permissions.assertIsEnabled().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Applying permissions…"))).performClick()
    composeRule.onNodeWithText(nativeString("Back")).assert(hasAnyAncestor(isDialog()))
    composeRule.onNode(hasText(nativeString("Read only")) and hasClickAction()).assertIsSelected().assertIsNotEnabled()
    composeRule.onNodeWithText(nativeString("Applying permissions…"), useUnmergedTree = true).assertIsDisplayed()

    updatePermissions("read-only", pending = false)
    composeRule.onNode(hasText(nativeString("Read only")) and hasClickAction()).assertIsSelected().assertIsEnabled()
    composeRule.onNodeWithText(nativeString("Applying permissions…"), useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("Back")).performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    permissions.assertIsEnabled().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Read only")))
  }

  @Test
  fun fullPermissionsRequireAdminEvenWhenOtherModesAreSelectable() {
    showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp })
    updatePermissions("guarded", pending = false)
    composeRule.runOnIdle {
      @Suppress("UNCHECKED_CAST")
      val scopes =
        NodeRuntime::class.java
          .getDeclaredField("_operatorScopes")
          .apply { isAccessible = true }
          .get(runtime) as MutableStateFlow<List<String>>
      scopes.value = listOf("operator.read", "operator.write")
    }
    openPermissionPicker()
    composeRule.onNode(hasText(nativeString("Guarded")) and SemanticsMatcher.expectValue(SemanticsProperties.Selected, true)).assertIsEnabled().assertIsSelected()
    composeRule
      .onNode(hasText(nativeString("Full access")) and hasClickAction())
      .performScrollTo()
      .assertIsDisplayed()
      .assertIsNotEnabled()
    composeRule.onNodeWithText(nativeString("You don’t have permission to turn on Full access."), useUnmergedTree = true).assertIsDisplayed()
  }

  @Test
  fun olderGatewayKeepsModelSelectionButExplainsUnavailablePermissions() {
    showChat(viewportWidth = 320.dp, viewportHeight = { 640.dp })
    updatePermissions("guarded", pending = false)
    composeRule.runOnIdle {
      ChatController::class.java
        .getDeclaredField("gatewayAdvertisesCapability")
        .apply { isAccessible = true }
        .set(controller, { _: String -> false })
      NodeRuntime::class.java
        .getDeclaredMethod("replaceGatewayCapabilities", Set::class.java, PersonalSessionPinAccess.Verified::class.java)
        .apply { isAccessible = true }
        .invoke(runtime, emptySet<String>(), null)
    }
    openPermissionPicker()
    composeRule.onNodeWithText(nativeString("Update the Gateway to change session permissions.")).assertIsDisplayed()
    composeRule.onNode(hasText(nativeString("Guarded")) and hasClickAction()).performScrollTo().assertIsNotEnabled()
    composeRule.onNodeWithText(nativeString("Back")).performScrollTo().performClick()
    composeRule.onNodeWithContentDescription(nativeString("Model")).assertIsEnabled().performClick()
    composeRule.onNode(hasText(nativeString("Default model")) and hasClickAction()).performScrollTo().assertIsEnabled()
  }

  private fun updatePermissions(
    mode: String?,
    pending: Boolean,
  ) {
    composeRule.runOnIdle {
      val sessionKey = controller.sessionKey.value
      val sessionId =
        controller.sessions.value
          .firstOrNull { it.key == sessionKey }
          ?.sessionId ?: "permission-layout-session"
      controller.handleGatewayEvent(
        "sessions.changed",
        """{"reason":"patch","session":{"key":"$sessionKey","sessionId":"$sessionId","agentId":"main","permissionMode":${mode?.let { "\"$it\"" } ?: "null"},"permissionModePending":$pending}}""",
      )
    }
  }

  private fun showProgressCard(
    viewModel: MainViewModel,
    steps: List<String>,
    markdown: String? = null,
  ) {
    val response =
      buildJsonObject {
        put(
          "card",
          buildJsonObject {
            put("sessionKey", JsonPrimitive(controller.sessionKey.value))
            put("revision", JsonPrimitive(1))
            put("updatedAt", JsonPrimitive(System.currentTimeMillis()))
            markdown?.let { put("markdown", JsonPrimitive(it)) }
            put(
              "steps",
              buildJsonArray {
                steps.forEachIndexed { index, step ->
                  add(
                    buildJsonObject {
                      put("step", JsonPrimitive(step))
                      put("status", JsonPrimitive(if (index == 0) "in_progress" else "pending"))
                    },
                  )
                }
              },
            )
          },
        )
      }.toString()
    val leaseField = ChatController::class.java.getDeclaredField("captureRequestLease").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val captureLease = leaseField.get(controller) as (ChatCacheScope?) -> GatewaySession.RequestLease?
    val progressLease: (ChatCacheScope?) -> GatewaySession.RequestLease? = { gatewayScope ->
      captureLease(gatewayScope)?.let { lease ->
        GatewaySession.RequestLease(
          endpointStableId = lease.endpointStableId,
          isCurrentImpl = lease::isCurrent,
          commitIfCurrentImpl = lease::commitIfCurrent,
        ) { method, params, timeoutMs, withEnqueue ->
          if (method == "progressCard.get") {
            withEnqueue {}
            response
          } else {
            lease.request(method, params, timeoutMs, withEnqueue)
          }
        }
      }
    }
    composeRule.runOnIdle {
      leaseField.set(controller, progressLease)
      controller.handleGatewayEvent(
        "progressCard.changed",
        """{"sessionKey":"${controller.sessionKey.value}","revision":1}""",
      )
    }
    // The UI's ViewModel bridge publishes after the controller's IO result.
    val progressCardRefresh =
      object : IdlingResource {
        override val isIdleNow: Boolean
          get() =
            viewModel.chatProgressCard.value?.let { card ->
              card.revision == 1 && card.markdown == markdown && card.steps.map { it.step } == steps
            } == true

        override fun getDiagnosticMessageIfBusy(): String = "Rendered progress card=${viewModel.chatProgressCard.value} expected steps=$steps markdown=$markdown"
      }
    composeRule.registerIdlingResource(progressCardRefresh)
    try {
      composeRule.waitForIdle()
    } finally {
      composeRule.unregisterIdlingResource(progressCardRefresh)
    }
    assertEquals(
      "The rendered progress card must publish all fixture steps",
      steps,
      viewModel.chatProgressCard.value
        ?.steps
        ?.map { it.step },
    )
  }

  private fun assertPhysicalEnterDuringActiveRun(
    talkActive: Boolean,
    expectedSends: Int,
  ) {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = AndroidScreenshotFixture.gatewayId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "Test gateway",
      ),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val viewModel = showChat(talkActive = talkActive)
    val owner = viewModel.captureChatShareOwner()
    assertTrue("The fixture must have an active run", controller.pendingRunCount.value > 0)
    assertTrue("The composer must have a routable controller owner", controller.isCurrentComposerOwner(owner))
    withChatSendRequests { sent ->
      val draft = "Physical follow-up"
      val editor = composerEditor()
      editor.performClick()
      editor.performTextReplacement(draft)
      assertComposerControlsVisible(talkActive = talkActive, primaryAction = if (talkActive) "Stop" else "Send")
      if (!talkActive) composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsEnabled()
      composeRule.runOnIdle {
        val root = WindowInspector.getGlobalWindowViews().single { it.hasFocus() }
        assertTrue("The focused editor must consume Enter down", root.dispatchKeyEventPreIme(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER)))
        assertTrue("The focused editor must consume Enter up", root.dispatchKeyEventPreIme(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER)))
      }
      composeRule.waitUntil(timeoutMillis = 5_000) {
        composeRule.runOnIdle { owner !in viewModel.chatComposerState.sendStates.value }
      }
      assertEquals(List(expectedSends) { JsonPrimitive(draft) }, sent.map { it["message"] })
      editor.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString(if (expectedSends == 0) draft else "")))
    }
  }

  private fun withDeferredPickerAttachment(
    caption: String,
    assertions: (MainViewModel, PendingAttachment, CompletableDeferred<PendingAttachment>) -> Unit,
  ) {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = AndroidScreenshotFixture.gatewayId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "Test gateway",
      ),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val model = showChat(viewportHeight = { 640.dp })
    val owner = model.captureChatShareOwner()
    val attachment =
      PendingAttachment(
        id = "picked-note",
        fileName = "picked-note.md",
        mimeType = "text/markdown",
        base64 = Base64.getEncoder().encodeToString("# Picked note".toByteArray()),
      )
    val entered = CompletableDeferred<Unit>()
    val release = CompletableDeferred<PendingAttachment>()
    composerEditor().performTextReplacement(caption)
    composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsEnabled()
    try {
      composeRule.runOnIdle {
        val authorization = requireNotNull(model.chatComposerState.beginMediaAcquisition(owner))
        model.importChatComposerAttachments(owner, authorization, model.mainSessionKey.value, listOf(Uri.EMPTY)) {
          entered.complete(Unit)
          release.await()
        }
      }
      composeRule.waitUntil { entered.isCompleted }
      assertions(model, attachment, release)
    } finally {
      release.cancel()
    }
  }

  private fun assertDraftKeepsDisabledSendWhileAdmissionIsPending(
    text: String = "",
    attachment: PendingAttachment? = null,
  ) {
    val viewModel = showChat()
    val owner = viewModel.captureChatShareOwner()
    composeRule.runOnIdle {
      assertTrue("The prior run must remain active", controller.pendingRunCount.value > 0)
      viewModel.chatComposerState.addAttachments(owner, listOfNotNull(attachment))
    }
    val editor = composerEditor()
    if (text.isNotEmpty()) editor.performTextReplacement(text)
    composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsEnabled()

    val admissionId = composeRule.runOnIdle { requireNotNull(viewModel.chatComposerState.tryBeginTrackedSend(owner)) }
    try {
      composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsNotEnabled()
      composeRule.onNodeWithText(nativeString("Queuing message…")).assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Start Talk").assertDoesNotExist()
    } finally {
      composeRule.runOnIdle { viewModel.chatComposerState.finishTrackedSend(admissionId) }
    }

    composeRule.onNodeWithContentDescription("Send").assertIsDisplayed().assertIsEnabled()
    composeRule.onNodeWithText(nativeString("Queuing message…")).assertDoesNotExist()
    if (text.isNotEmpty()) editor.assertTextEquals(text)
    attachment?.let { composeRule.onNodeWithText(it.fileName).assertIsDisplayed() }
  }

  @Test
  fun connectedEmptyChatDoesNotClaimGatewayOfflineWhileHealthIsPending() =
    withConnectedUnreadyEmptyChat(rejectHealth = false) { _, _, _ ->
      composeRule.onNodeWithText(nativeString("Gateway offline")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Chat not ready")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Use Refresh chat to check Gateway health.")).assertIsDisplayed()
    }

  @Test
  fun connectedEmptyChatDoesNotClaimGatewayOfflineAfterHealthFails() =
    withConnectedUnreadyEmptyChat(rejectHealth = true) { _, _, _ ->
      composeRule.onNodeWithText(nativeString("Gateway offline")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Chat not ready")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Use Refresh chat to check Gateway health.")).assertIsDisplayed()
    }

  @Test
  fun connectedChatWithFailedHealthQueuesAndSendsAfterRecovery() =
    withConnectedUnreadyEmptyChat(rejectHealth = true) { model, sent, recover ->
      val owner = model.captureChatShareOwner()
      val message = "Readiness recovery control"
      val editor = composerEditor()
      editor.performTextReplacement(message)
      composeRule.onNodeWithContentDescription(nativeString("Send")).assertIsEnabled().performClick()
      composeRule.waitUntil {
        composeRule.runOnIdle {
          owner !in model.chatComposerState.sendStates.value &&
            model.chatOutboxItems.value
              .singleOrNull()
              ?.status == ChatOutboxStatus.Queued
        }
      }
      assertTrue(sent.isEmpty())
      editor.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("")))
      assertTrue(model.gatewayConnectionDisplay.value.isConnected)
      assertFalse(model.chatHealthOk.value)
      recover()
      composeRule.waitUntil {
        composeRule.runOnIdle { model.chatHealthOk.value && sent.isNotEmpty() }
      }
      assertEquals(listOf(JsonPrimitive(message)), sent.map { it["message"] })
      assertTrue(model.gatewayConnectionDisplay.value.isConnected)
    }

  @Test
  fun emptyChatLabelsFollowHealthRecoveryAndActualDisconnect() =
    withConnectedUnreadyEmptyChat(rejectHealth = false) { model, _, recover ->
      recover()
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.gatewayConnectionDisplay.value.isConnected && model.chatHealthOk.value &&
            !model.chatHistoryLoading.value && model.chatMessages.value.isEmpty()
        }
      }
      composeRule.onNodeWithText(nativeString("Ready when you are")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Start with a prompt, or use voice.")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Gateway offline")).assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Chat not ready")).assertDoesNotExist()
      composeRule.runOnUiThread { model.disconnect() }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          !model.gatewayConnectionDisplay.value.isConnected && !model.isConnected.value &&
            !model.chatHealthOk.value && model.chatMessages.value.isEmpty()
        }
      }
      composeRule
        .onNode(
          hasText(nativeString("Gateway offline")) and
            hasAnySibling(hasText(nativeString("Use the recovery options below to reconnect."))),
        ).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Use the recovery options below to reconnect.")).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Chat not ready")).assertDoesNotExist()
    }

  private fun withConnectedUnreadyEmptyChat(
    rejectHealth: Boolean,
    assertions: (MainViewModel, ConcurrentLinkedQueue<JsonObject>, () -> Unit) -> Unit,
  ) {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(
        stableId = AndroidScreenshotFixture.gatewayId,
        kind = GatewayRegistryEntryKind.MANUAL,
        name = "Test gateway",
      ),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val model = showChat(viewportHeight = { 720.dp })
    val requestField = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalRequest = requestField.get(controller) as suspend (String, String, String?) -> String
    val leaseField = ChatController::class.java.getDeclaredField("captureRequestLease").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalLease = leaseField.get(controller) as (ChatCacheScope?) -> GatewaySession.RequestLease?
    val healthEntered = CompletableDeferred<Unit>()
    val releaseHealth = CompletableDeferred<Unit>()
    val healthFinished = CompletableDeferred<Unit>()
    val failHealth = AtomicBoolean(rejectHealth)
    val sent = ConcurrentLinkedQueue<JsonObject>()
    val sessionKey = "agent:main:readiness-empty"
    val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
      when (method) {
        "chat.history" -> {
          """{"sessionId":"readiness-empty","messages":[]}"""
        }

        "question.list" -> {
          """{"questions":[]}"""
        }

        "progressCard.get" -> {
          """{"card":null}"""
        }

        "health" -> {
          healthEntered.complete(Unit)
          try {
            releaseHealth.await()
            check(!failHealth.get()) { "Synthetic health failure" }
            originalRequest(gatewayId, method, params)
          } finally {
            healthFinished.complete(Unit)
          }
        }

        "chat.send" -> {
          val payload = Json.parseToJsonElement(requireNotNull(params)).jsonObject
          sent.add(payload)
          buildJsonObject {
            put("runId", payload.getValue("idempotencyKey"))
            put("status", JsonPrimitive("started"))
          }.toString()
        }

        else -> {
          originalRequest(gatewayId, method, params)
        }
      }
    }
    val captureLease: (ChatCacheScope?) -> GatewaySession.RequestLease? = { scope ->
      originalLease(scope)?.let { lease ->
        GatewaySession.RequestLease(
          endpointStableId = lease.endpointStableId,
          isCurrentImpl = lease::isCurrent,
          commitIfCurrentImpl = lease::commitIfCurrent,
        ) { method, params, timeout, withEnqueue ->
          if (method == "health") {
            withEnqueue {}
            request(lease.endpointStableId, method, params)
          } else {
            lease.request(method, params, timeout, withEnqueue)
          }
        }
      }
    }
    try {
      requestField.set(controller, request)
      leaseField.set(controller, captureLease)
      if (rejectHealth) releaseHealth.complete(Unit)
      composeRule.runOnUiThread { controller.load(sessionKey, ownerAgentId = "main") }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          healthEntered.isCompleted && (!rejectHealth || healthFinished.isCompleted) &&
            model.gatewayConnectionDisplay.value.isConnected && model.isConnected.value &&
            model.chatSessionKey.value == sessionKey && !model.chatHistoryLoading.value &&
            model.chatMessages.value.isEmpty() && !model.chatHealthOk.value &&
            model.pendingRunCount.value == 0 && model.chatOutboxItems.value.isEmpty()
        }
      }
      assertEquals(!rejectHealth, !healthFinished.isCompleted)
      assertTrue(controller.isCurrentComposerOwner(model.captureChatShareOwner()))
      println("CHAT_READINESS connected=true historyComplete=true rows=0 health=false healthFinished=${healthFinished.isCompleted}")
      assertions(model, sent) {
        failHealth.set(false)
        releaseHealth.complete(Unit)
        composeRule.runOnUiThread { controller.refresh() }
      }
    } finally {
      releaseHealth.complete(Unit)
      leaseField.set(controller, originalLease)
      requestField.set(controller, originalRequest)
    }
  }

  private fun withReaderHistory(
    assistantCount: Int,
    assistantText: (Int) -> String = { "Reader answer ${it + 1}" },
    viewportHeight: () -> Dp = { 640.dp },
    viewportWidth: Dp = 360.dp,
    fontScale: () -> Float = { 1f },
    onOpenSidebar: () -> Unit = {},
    useChatShell: Boolean = false,
    displayFeatures: (() -> List<DisplayFeature>)? = null,
    additionalAssistantMessages: () -> List<String> = { emptyList() },
    onRequest: (String) -> Unit = {},
    historyReply: suspend (JsonObject) -> JsonObject = { it },
    sendReply: CompletableDeferred<String>? = null,
    userText: String = "Reader prompt",
    inFlightRunId: String? = null,
    assertions: (MainViewModel) -> Unit,
  ) {
    val sessionKey = "agent:main:reader-history"
    val texts = listOf(userText) + List(assistantCount, assistantText)

    fun history() =
      buildJsonObject {
        put("sessionId", JsonPrimitive("reader-history"))
        inFlightRunId?.let { runId -> put("inFlightRun", buildJsonObject { put("runId", JsonPrimitive(runId)) }) }
        put(
          "messages",
          buildJsonArray {
            (texts + additionalAssistantMessages()).forEachIndexed { index, text ->
              add(
                buildJsonObject {
                  put("role", JsonPrimitive(if (index == 0) "user" else "assistant"))
                  put("content", JsonPrimitive(text))
                },
              )
            }
          },
        )
      }
    val requestField = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalRequest = requestField.get(controller) as suspend (String, String, String?) -> String
    val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
      onRequest(method)
      when (method) {
        "chat.history" -> historyReply(history()).toString()
        "chat.send" -> sendReply?.await() ?: originalRequest(gatewayId, method, params)
        "question.list" -> """{"questions":[]}"""
        "progressCard.get" -> """{"card":null}"""
        else -> originalRequest(gatewayId, method, params)
      }
    }
    try {
      requestField.set(controller, request)
      // A new selection fences the constructor's earlier screenshot-history load.
      composeRule.runOnUiThread { controller.load(sessionKey, ownerAgentId = "main") }
      val model =
        showChat(
          viewportWidth = viewportWidth,
          viewportHeight = viewportHeight,
          fontScale = fontScale,
          expectedMessageCount = texts.size,
          onOpenSidebar = onOpenSidebar,
          useChatShell = useChatShell,
          displayFeatures = displayFeatures,
        )
      composeRule.waitUntil(timeoutMillis = 5_000) {
        composeRule.runOnIdle {
          val runReady =
            if (inFlightRunId == null) {
              model.pendingRunCount.value == 0
            } else {
              model.pendingRunCount.value == 1 && model.chatSelectedActiveRunPresentation.value.runId == inFlightRunId
            }
          model.chatSessionKey.value == sessionKey &&
            !model.chatHistoryLoading.value && model.chatHealthOk.value &&
            model.chatMessages.value.map { message -> message.content.mapNotNull { it.text }.joinToString("\n") } == texts &&
            runReady && model.chatStreamingAssistant.value?.text == null &&
            model.chatPendingToolCalls.value.isEmpty() &&
            model.chatOutboxItems.value.isEmpty() && model.chatProgressCard.value == null &&
            questionsForSession(model.chatQuestions.value, sessionKey, model.mainSessionKey.value, "main").isEmpty()
        }
      }
      composeRule.waitForIdle()
      assertions(model)
    } finally {
      sendReply?.cancel()
      requestField.set(controller, originalRequest)
    }
  }

  @Test
  fun heldRenamesStayOutsideHistoryAndEachActionUsesItsOwnCommand() {
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"))
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    val model = showChat(viewportHeight = { 720.dp })
    val store = ReflectionHelpers.getField<ChatCommandOutbox>(controller, "commandOutbox")
    val gateway = AndroidScreenshotFixture.gatewayId
    val items =
      runBlocking(Dispatchers.IO) {
        for ((title, reason) in listOf("Summer" to OUTBOX_RENAME_CHANGED_ERROR, "Winter" to OUTBOX_RENAME_UNVERIFIED_ERROR)) {
          val queued = store.enqueue(gateway, model.chatSessionKey.value, "/name $title", "low", System.currentTimeMillis(), ownerAgentId = "main", idempotencyKey = title) as ChatOutboxEnqueueResult.Queued
          assertEquals(1, store.updateStatusIfAttempt(queued.item.id, queued.item.attemptVersion, ChatOutboxStatus.Failed, 0, reason))
        }
        store.load(gateway)
      }
    composeRule.runOnIdle {
      controllerFlow<Boolean>("_healthOk").value = false
      controllerFlow<List<ChatOutboxItem>>("_outboxItems").value = items
    }
    val inHistory = hasAnyAncestor(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex))
    for (title in listOf("Summer", "Winter")) {
      composeRule.onNode(hasText(title, substring = true) and inHistory).assertDoesNotExist()
      composeRule.onNodeWithText(title, substring = true).performScrollTo().assertIsDisplayed()
    }
    composeRule.onAllNodesWithText("Retry")[1].performScrollTo().performClick()
    composeRule.waitUntil { composeRule.runOnIdle { model.chatOutboxItems.value.any { it.id == "Winter" && it.status == ChatOutboxStatus.Queued } } }
    composeRule.onNode(hasText("Delete") and !inHistory).performScrollTo().performClick()
    composeRule.waitUntil { composeRule.runOnIdle { model.chatOutboxItems.value.map { it.id } == listOf("Winter") } }
  }

  @Test
  @Config(qualifiers = "en-rUS-w360dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
  fun deliveryTransitionsKeepRoleGeometryInFullChatScreen() =
    withReaderHistory(
      assistantCount = 1,
      assistantText = { "I will keep the summary concise." },
      userText = "Summarize the release checklist.",
      inFlightRunId = "bubble-proof-run",
      viewportHeight = { 800.dp },
    ) { model ->
      val runId = checkNotNull(model.chatSelectedActiveRunPresentation.value.runId)
      val text = "Include the remaining review items."
      val initialMessages = model.chatMessages.value
      val queued =
        ChatOutboxItem(
          id = "bubble-proof-outbox",
          sessionKey = model.chatSessionKey.value,
          text = text,
          thinkingLevel = "low",
          createdAtMs = 0L,
          status = ChatOutboxStatus.Queued,
          retryCount = 0,
          lastError = null,
          ownerAgentId = "main",
          attachments = listOf(ChatOutboxAttachment("notes", "file", "application/pdf", "checklist.pdf", null, 12L)),
        )
      val geometryFailures = mutableListOf<String>()

      fun verifyGeometry(label: String) {
        val transcriptWidth =
          composeRule
            .onNodeWithTag("chat-viewport")
            .fetchSemanticsNode()
            .boundsInRoot.width - with(composeRule.density) { 32.dp.toPx() }
        val reference = composeRule.onNode(hasContentDescription("You") and hasText("Summarize the release checklist.")).fetchSemanticsNode().boundsInRoot
        val actual =
          composeRule
            .onNode(hasContentDescription("You") and hasText(text))
            .assertIsDisplayed()
            .fetchSemanticsNode()
            .boundsInRoot
        val assistant = composeRule.onNode(hasContentDescription("OpenClaw") and hasText("I will keep the summary concise.")).fetchSemanticsNode().boundsInRoot
        // Confirmed attachments have their own wider envelope; the 78% budget belongs to text.
        val textSurface = checkNotNull(composeRule.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().parent)
        assertTrue("Measure the visible text surface, not the merged message host", SemanticsProperties.Shape in textSurface.config)
        val textBounds = textSurface.boundsInRoot
        if (textBounds.width > transcriptWidth * 0.78f + 1f || kotlin.math.abs(reference.right - textBounds.right) > 1f) {
          geometryFailures += "$label: user text surface exceeds text budget or differs from confirmed trailing edge: $textBounds vs $reference"
        }
        if (actual.width > transcriptWidth + 1f || kotlin.math.abs(reference.right - actual.right) > 1f) {
          geometryFailures += "$label: user message exceeds transcript width or differs from confirmed trailing edge: $actual vs $reference"
        }
        if (model.chatSelectedActiveRunPresentation.value.count > 0 && model.chatStreamingAssistant.value?.text == null) {
          val typing =
            composeRule
              .onNode(hasContentDescription("OpenClaw") and hasAnyDescendant(hasContentDescription("Working")))
              .assertIsDisplayed()
              .fetchSemanticsNode()
              .boundsInRoot
          if (typing.width > transcriptWidth + 1f || kotlin.math.abs(assistant.left - typing.left) > 1f) {
            geometryFailures += "$label: typing exceeds assistant width or differs from its leading edge: $typing vs $assistant"
          }
        }
      }

      fun capture(name: String) {
        val directory = System.getenv("OPENCLAW_CHAT_WORK_PROOF_DIR") ?: return
        val folder = File(directory)
        check(folder.isDirectory || folder.mkdirs())
        val image = composeRule.onNodeWithTag("chat-viewport").captureToImage().asAndroidBitmap()
        assertEquals(360, image.width)
        assertEquals(800, image.height)
        File(folder, "$name.png").outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
      }
      ChatOutboxStatus.entries.forEach { status ->
        composeRule.runOnIdle {
          controllerFlow<List<ChatOutboxItem>>("_outboxItems").value =
            listOf(queued.copy(status = status, lastError = if (status == ChatOutboxStatus.Failed) "Connection interrupted; retry when ready." else null))
        }
        composeRule.onNodeWithText("📎 checklist.pdf", useUnmergedTree = true).assertIsDisplayed()
        if (status == ChatOutboxStatus.Queued) capture("queued-and-working")
        if (status == ChatOutboxStatus.Failed) capture("failed-and-working")
        verifyGeometry(status.name)
        if (status == ChatOutboxStatus.Failed) composeRule.onNodeWithText("Retry").assertIsDisplayed() else composeRule.onNodeWithText("Retry").assertDoesNotExist()
        when (status) {
          ChatOutboxStatus.Queued, ChatOutboxStatus.Failed, ChatOutboxStatus.Stopped -> composeRule.onNodeWithText("Delete").assertIsDisplayed()
          ChatOutboxStatus.Sending, ChatOutboxStatus.Accepted -> composeRule.onNodeWithText("Delete").assertDoesNotExist()
        }
      }
      composeRule.runOnIdle {
        controllerFlow<List<ChatOutboxItem>>("_outboxItems").value = listOf(queued.copy(status = ChatOutboxStatus.Failed, ownerAgentId = null))
      }
      composeRule.onNodeWithText("Messages to recover").assertIsDisplayed()
      composeRule.onNodeWithText("Retry").assertDoesNotExist()
      composeRule.onNodeWithText("Delete").assertIsDisplayed()
      capture("recovery")
      verifyGeometry("recovery")
      composeRule.runOnIdle {
        controllerFlow<List<ChatOutboxItem>>("_outboxItems").value = emptyList()
        controllerFlow<List<ChatMessage>>("_messages").value =
          initialMessages + ChatMessage("bubble-proof-confirmed", "user", listOf(ChatMessageContent(text = text), ChatMessageContent(type = "file", fileName = "checklist.pdf")), null)
        controller.handleGatewayEvent(
          "chat",
          """{"sessionKey":"${model.chatSessionKey.value}","runId":"$runId","seq":1,"state":"delta","message":{"role":"assistant","content":[{"type":"text","text":"Two reviews remain before release."}]}}""",
        )
      }
      composeRule.onNodeWithText("OpenClaw · Live", useUnmergedTree = true).assertIsDisplayed()
      capture("streaming")
      verifyGeometry("streaming")
      composeRule.runOnIdle {
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"${model.chatSessionKey.value}","runId":"$runId","seq":2,"stream":"lifecycle","data":{"phase":"end"}}""",
        )
        controllerFlow<List<ChatMessage>>("_messages").value +=
          ChatMessage("bubble-proof-answer", "assistant", listOf(ChatMessageContent(text = "Two reviews remain before release.")), null)
      }
      composeRule.onNodeWithText("Two reviews remain before release.", useUnmergedTree = true).assertIsDisplayed()
      composeRule
        .onNode(
          SemanticsMatcher("voice options remain available") { node ->
            node.config.getOrNull(SemanticsActions.OnLongClick)?.label == nativeString("Voice options")
          },
        ).assertIsDisplayed()
      capture("confirmed")
      verifyGeometry("confirmed")
      assertTrue(geometryFailures.joinToString("\n"), geometryFailures.isEmpty())
    }

  private fun onReaderCleanupThread(action: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) action() else InstrumentationRegistry.getInstrumentation().runOnMainSync { action() }
  }

  private fun drawReaderFrame(
    root: ViewRootForTest,
    bitmap: Bitmap,
    onDraw: (List<SemanticsNode>) -> Unit,
  ): Boolean {
    var cancelled = true
    val traversal =
      composeRule.runOnUiThread {
        CoroutineScope(StandardTestDispatcher(composeRule.mainClock.scheduler)).launch(start = CoroutineStart.UNDISPATCHED) {
          delay(16)
          root.measureAndLayoutForTest()
          cancelled = root.view.viewTreeObserver.dispatchOnPreDraw()
          if (!cancelled) {
            root.view.draw(Canvas(bitmap))
            onDraw(root.semanticsOwner.getAllSemanticsNodes(mergingEnabled = false))
          }
        }
      }
    composeRule.mainClock.advanceTimeByFrame()
    assertTrue("The native reader traversal must execute", traversal.isCompleted)
    return cancelled
  }

  private fun firstSavedReaderDraw(
    live: SemanticsNode,
    marker: String,
  ): DpRect {
    val root = checkNotNull(live.root) as ViewRootForTest
    val bitmap = Bitmap.createBitmap(root.view.width, root.view.height, Bitmap.Config.ARGB_8888)
    var replacementDrawn = false
    var drawn: DpRect? = null
    try {
      composeRule.runOnUiThread { Snapshot.sendApplyNotifications() }
      composeRule.mainClock.advanceTimeBy(0, ignoreFrameDuration = true)
      for (frame in 0 until 3) {
        val cancelled =
          drawReaderFrame(root, bitmap) { nodes ->
            val saved = nodes.any { it.config.getOrNull(SemanticsProperties.Text)?.any { text -> text.text == "The final paragraph." } == true }
            if (saved && nodes.none { it.id == live.id }) {
              replacementDrawn = true
              val target = nodes.singleOrNull { it.config.getOrNull(SemanticsProperties.Text)?.any { text -> text.text == marker } == true }
              if (target != null) {
                val layouts = mutableListOf<TextLayoutResult>()
                check(checkNotNull(target.config[SemanticsActions.GetTextLayoutResult].action)(layouts))
                drawn = readerMarkerBounds(marker, layouts.single(), target.positionInRoot, substring = false)
              }
            }
          }
        println("READER_SAVED_DRAW frame=$frame cancelled=$cancelled replacement=$replacementDrawn passage=$drawn")
        if (replacementDrawn) {
          assertTrue("The first saved replacement draw must contain the reading marker", drawn != null)
          break
        }
      }
      assertTrue("Saved content must reach an actual non-vetoed native draw", replacementDrawn)
      return checkNotNull(drawn)
    } finally {
      bitmap.recycle()
    }
  }

  private fun drawUnreadableReaderWindow(
    root: ViewRootForTest,
    retainedTranscript: SemanticsNode,
    expectedHeight: Int,
  ): Boolean {
    val bitmap = Bitmap.createBitmap(root.view.width, root.view.height, Bitmap.Config.ARGB_8888)
    var painted = false
    try {
      composeRule.runOnUiThread { Snapshot.sendApplyNotifications() }
      composeRule.mainClock.advanceTimeBy(0, ignoreFrameDuration = true)
      for (frame in 0 until 3) {
        val cancelled =
          drawReaderFrame(root, bitmap) { nodes ->
            val chrome =
              listOfNotNull(
                nodes.firstOrNull { it.config.getOrNull(SemanticsProperties.ContentDescription)?.contains(nativeString("Show Sidebar")) == true },
                nodes.single { it.config.getOrNull(SemanticsProperties.TestTag) == "chat-composer-surface" },
              )
            painted =
              chrome.all { node ->
                val bounds = node.boundsInRoot
                (maxOf(0, bounds.top.toInt()) until minOf(bitmap.height, ceil(bounds.bottom).toInt())).any { y ->
                  (maxOf(0, bounds.left.toInt()) until minOf(bitmap.width, ceil(bounds.right).toInt())).any { x ->
                    val pixel = bitmap.getPixel(x, y)
                    pixel != 0 && pixel != renderedCanvasColor.toArgb()
                  }
                }
              }
          }
        val transcriptHeight = composeRule.runOnUiThread { readerWindowGeometry(root, retainedTranscript) }
        assertEquals("The transcript must retain the requested physical-pixel height", expectedHeight, transcriptHeight)
        println("READER_WINDOW_DRAW targetHeight=$expectedHeight frame=$frame cancelled=$cancelled transcriptHeight=$transcriptHeight chromePainted=$painted")
        if (painted) break
      }
      return painted
    } finally {
      bitmap.recycle()
    }
  }

  private fun readerWindowGeometry(
    root: ViewRootForTest,
    retainedTranscript: SemanticsNode,
  ): Int {
    val nodes = root.semanticsOwner.getAllSemanticsNodes(mergingEnabled = false)
    val viewport = nodes.singleOrNull { it.config.getOrNull(SemanticsProperties.TestTag) == "chat-viewport" }
    val composer = nodes.singleOrNull { it.config.getOrNull(SemanticsProperties.TestTag) == "chat-composer-surface" }
    val attached = retainedTranscript.layoutInfo.isAttached
    assertTrue("The native window must retain positive area", root.view.width > 0 && root.view.height > 0)
    assertTrue("The root and composer must retain positive area", listOf(viewport, composer).all { it != null && it.boundsInRoot.width > 0f && it.boundsInRoot.height > 0f })
    assertTrue("The retained transcript must still be attached for its measured size", attached)
    return retainedTranscript.size.height
  }

  private fun readerMarkerBounds(
    marker: String,
    speaker: String = "OpenClaw",
    substring: Boolean = false,
    occurrence: Int? = null,
  ): DpRect {
    val match = hasText(marker, substring = substring) and hasAnyAncestor(hasContentDescription(nativeString(speaker)))
    val target =
      if (occurrence == null) composeRule.onNode(match, useUnmergedTree = true) else composeRule.onAllNodes(match, useUnmergedTree = true)[occurrence]
    val layouts = mutableListOf<TextLayoutResult>()
    target.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
    return readerMarkerBounds(marker, layouts.single(), target.fetchSemanticsNode().positionInRoot, substring)
  }

  private fun readerMarkerBounds(
    marker: String,
    layout: TextLayoutResult,
    position: Offset,
    substring: Boolean,
  ): DpRect {
    val text = layout.layoutInput.text.text
    if (!substring) assertEquals("The rendered marker must remain intact", marker, text)
    val start = text.indexOf(marker)
    assertTrue("The rendered marker must be present", start >= 0)
    val glyphs = marker.indices.filterNot { marker[it].isWhitespace() }.map { layout.getBoundingBox(start + it).translate(position) }
    assertTrue(
      "Marker glyphs need finite positive geometry: $glyphs",
      glyphs.isNotEmpty() && glyphs.all { it.left.isFinite() && it.top.isFinite() && it.right.isFinite() && it.bottom.isFinite() && it.width > 0 && it.height > 0 },
    )
    return with(composeRule.density) {
      DpRect(glyphs.minOf { it.left }.toDp(), glyphs.minOf { it.top }.toDp(), glyphs.maxOf { it.right }.toDp(), glyphs.maxOf { it.bottom }.toDp())
    }
  }

  private fun readerTranscript() =
    composeRule.onNode(
      SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex) and hasAnyAncestor(hasTestTag("chat-viewport")),
    )

  private fun readerHeaderControl(label: String) =
    composeRule.onNode(
      hasContentDescription(nativeString(label)) and hasClickAction() and hasAnyAncestor(hasTestTag("chat-viewport")),
    )

  private fun assertReaderHeaderControl(label: String): DpRect {
    val bounds = readerHeaderControl(label).assertIsDisplayed().assertIsEnabled().getUnclippedBoundsInRoot()
    val root = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
    val transcript = readerTranscript().getUnclippedBoundsInRoot()
    val retainsTouchTarget =
      with(composeRule.density) {
        (bounds.right - bounds.left).roundToPx() >= 48.dp.roundToPx() &&
          (bounds.bottom - bounds.top).roundToPx() >= 48.dp.roundToPx()
      }
    assertTrue("The full $label target remains at least 48dp: $bounds", retainsTouchTarget)
    assertTrue(
      "The full $label target stays inside the visible root: $bounds within $root",
      bounds.left >= root.left && bounds.right <= root.right && bounds.top >= root.top && bounds.bottom <= root.bottom,
    )
    assertTrue("The $label target stays outside transcript content: $bounds versus $transcript", bounds.bottom <= transcript.top)
    return bounds
  }

  private fun assertReaderHistoryFits(assistantCount: Int): Dp {
    val messages = listOf("You" to "Reader prompt") + (1..assistantCount).map { index -> "OpenClaw" to "Reader answer $index" }
    val rows =
      messages.map { (role, text) ->
        assertReaderMessageVisible(role, text)
        composeRule.onNode(hasContentDescription(nativeString(role)) and hasText(text)).getUnclippedBoundsInRoot()
      }
    val range = readerTranscript().fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
    assertEquals("All loaded rows reach the latest edge", 0f, range.value(), 0f)
    assertEquals("All loaded rows fit without scrolling", 0f, range.maxValue(), 0f)
    composeRule.onNodeWithContentDescription(nativeString("Jump to latest")).assertDoesNotExist()
    return rows.maxOf { it.bottom } - rows.minOf { it.top }
  }

  private fun assertReaderMessageVisible(
    role: String,
    text: String,
  ) {
    val bounds =
      composeRule
        .onNode(hasContentDescription(nativeString(role)) and hasText(text))
        .assertIsDisplayed()
        .getUnclippedBoundsInRoot()
    val viewport = readerTranscript().getUnclippedBoundsInRoot()
    val root = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
    assertTrue(
      "The entire $role row stays inside the visible transcript: $bounds within $viewport / $root",
      bounds.right > bounds.left && bounds.bottom > bounds.top &&
        bounds.left >= maxOf(viewport.left, root.left) && bounds.right <= minOf(viewport.right, root.right) &&
        bounds.top >= maxOf(viewport.top, root.top) && bounds.bottom <= minOf(viewport.bottom, root.bottom),
    )
  }

  @Test
  @Config(sdk = [31])
  fun pendingDesktopHandoffReopensWithFreshAuthenticationWithoutResolving() {
    showChat(viewportHeight = { 760.dp })
    val prompt = desktopHandoffPrompt()
    // Seed Gateway-owned state at the native presentation boundary. Parser and settlement
    // behavior are covered through ChatController in ChatDesktopHandoffTest.
    composeRule.runOnIdle { controllerFlow<List<ChatQuestionPrompt>>("_questions").value = listOf(prompt) }
    composeRule.onNode(isDialog()).assertExists()
    composeRule.runOnIdle {
      @Suppress("UNCHECKED_CAST")
      val pages =
        NodeRuntime::class.java
          .getDeclaredField("_gatewayControlPage")
          .apply { isAccessible = true }
          .get(runtime) as MutableStateFlow<GatewayControlPage?>
      pages.value = checkNotNull(pages.value).copy(connectAuth = { _, _ -> JsonObject(emptyMap()) })
    }
    composeRule.onNode(isDialog()).assertExists()
    val firstViewer =
      composeRule.runOnIdle {
        val viewer = mountedDesktopViewer()
        val root = checkNotNull(runtime.gatewayControlPage.value).baseUrl
        assertTrue(viewer.webViewClient.shouldOverrideUrlLoading(viewer, BrowserNavigationRequest(root)))
        viewer
      }
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.onNode(hasText(nativeString("Open desktop"))).performClick()
    composeRule.onNode(isDialog()).assertExists()
    composeRule.runOnIdle {
      val reopened = mountedDesktopViewer()
      assertNotSame(firstViewer, reopened)
      assertTrue(reopened.url.orEmpty().contains("/focus/desktop/source/desktop-proof"))
    }
    composeRule.onNode(hasContentDescription(nativeString("Back")) and hasAnyAncestor(isDialog())).performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.runOnIdle {
      val retained = controller.questions.value.single()
      assertEquals(ChatQuestionStatus.Pending, retained.status())
      assertTrue(retained.promptOwner === prompt.promptOwner)
    }
  }

  @Test
  @Config(sdk = [31], qualifiers = "w900dp-h180dp-land")
  fun pendingDesktopHandoffKeepsDesktopAndSubmitReachableInShortWindow() {
    showChat()
    val prompt = desktopHandoffPrompt()
    composeRule.runOnIdle { controllerFlow<List<ChatQuestionPrompt>>("_questions").value = listOf(prompt) }
    composeRule.onNode(isDialog()).assertExists()

    composeRule.runOnIdle {
      val viewer = mountedDesktopViewer()
      // Robolectric reports this WebView child as 0x0; its interop host owns the
      // allocated native viewport. Actual WebView pixels are checked on the emulator.
      val nativeHost = checkNotNull(viewer.parent as? View)
      val minimumViewerHeight = with(composeRule.density) { 80.dp.toPx() }
      assertTrue(
        "The desktop host needs room for its 54dp controls and visible remote pixels: " +
          "host=${nativeHost.width}x${nativeHost.height}, root=${viewer.rootView.width}x${viewer.rootView.height}",
        nativeHost.height >= minimumViewerHeight,
      )
    }
    composeRule.onNode(hasText(nativeString("Ready to recheck")) and hasAnyAncestor(isDialog())).performScrollTo().assertIsDisplayed()
    val submit = composeRule.onNode(hasText(nativeString("Submit")) and hasAnyAncestor(isDialog())).assertIsDisplayed()
    val button = submit.getUnclippedBoundsInRoot()
    val dialog = composeRule.onNode(isDialog()).getUnclippedBoundsInRoot()
    assertTrue("Submit stays fully inside the short desktop dialog", button.top >= dialog.top && button.bottom <= dialog.bottom)
    composeRule.onNode(hasContentDescription(nativeString("Back")) and hasAnyAncestor(isDialog())).assertIsDisplayed().performClick()
    composeRule.onNode(isDialog()).assertDoesNotExist()
    composeRule.runOnIdle {
      assertEquals(
        ChatQuestionStatus.Pending,
        controller.questions.value
          .single()
          .status(),
      )
      assertTrue(
        controller.questions.value
          .single()
          .promptOwner === prompt.promptOwner,
      )
    }
  }

  private fun mountedDesktopViewer(): WebView {
    fun findViewer(view: View): WebView? {
      if (view is WebView) return view
      if (view is ViewGroup) {
        for (index in 0 until view.childCount) {
          findViewer(view.getChildAt(index))?.let { return it }
        }
      }
      return null
    }
    return checkNotNull(WindowInspector.getGlobalWindowViews().asReversed().firstNotNullOfOrNull(::findViewer))
  }

  private fun desktopHandoffPrompt(): ChatQuestionPrompt =
    ChatQuestionPrompt(
      Json.decodeFromString<QuestionRecord>(
        """{
          "id":"desktop-auth-recovery",
          "sessionKey":"${controller.sessionKey.value}",
          "agentId":"main",
          "runId":"original-desktop-run",
          "createdAtMs":1,
          "expiresAtMs":9223372036854775807,
          "status":"pending",
          "questions":[{
            "questionId":"required_action",
            "header":"Manual step",
            "question":"Complete the visible manual step, then return for a fresh check.",
            "desktop":{"source":{"kind":"environment","environmentId":"desktop-proof"}},
            "options":[{"label":"Ready to recheck"},{"label":"Stop this task"}],
            "isOther":false
          }]
        }""",
      ),
    )

  private fun showChatForDocumentImport(): MainViewModel {
    prefs.gatewayRegistry.upsert(
      GatewayRegistryEntry(stableId = AndroidScreenshotFixture.gatewayId, kind = GatewayRegistryEntryKind.MANUAL, name = "Test gateway"),
    )
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    return showChat(viewportHeight = { 720.dp })
  }

  private fun pickComposerDocument(uri: Uri?) {
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    composeRule.onNode(hasText(nativeString("Files")) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
    val request = checkNotNull(shadowOf(chatActivity).nextStartedActivityForResult)
    assertEquals(Intent.ACTION_OPEN_DOCUMENT, request.intent.action)
    assertEquals(listOf("*/*"), request.intent.getStringArrayExtra(Intent.EXTRA_MIME_TYPES)?.toList())
    val data = uri?.let { Intent().setData(it) }
    composeRule.runOnIdle {
      assertTrue(
        (chatActivity as ComponentActivity).activityResultRegistry.dispatchResult(
          request.requestCode,
          if (data == null) Activity.RESULT_CANCELED else Activity.RESULT_OK,
          data,
        ),
      )
    }
  }

  private fun registerComposerDocuments(
    pickerAuthority: String,
    documents: List<File>,
    displayName: (File) -> String? = { it.name },
    mimeType: (File) -> String? = { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.extension) },
  ): (File) -> Uri {
    val files = documents.associateBy { it.name }
    val provider =
      object : ContentProvider() {
        private fun document(uri: Uri): File = files.getValue(requireNotNull(uri.lastPathSegment))

        override fun onCreate(): Boolean = true

        override fun getType(uri: Uri): String? = mimeType(document(uri))

        override fun query(
          uri: Uri,
          projection: Array<out String>?,
          selection: String?,
          selectionArgs: Array<out String>?,
          sortOrder: String?,
        ): MatrixCursor {
          val file = document(uri)
          val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
          return MatrixCursor(columns).apply {
            addRow(
              columns.map { column ->
                when (column) {
                  OpenableColumns.DISPLAY_NAME -> displayName(file)
                  OpenableColumns.SIZE -> file.length()
                  else -> null
                }
              },
            )
          }
        }

        override fun openFile(
          uri: Uri,
          mode: String,
        ): ParcelFileDescriptor = ParcelFileDescriptor.open(document(uri), ParcelFileDescriptor.MODE_READ_ONLY)

        override fun insert(
          uri: Uri,
          values: ContentValues?,
        ): Uri = throw UnsupportedOperationException()

        override fun delete(
          uri: Uri,
          selection: String?,
          selectionArgs: Array<out String>?,
        ): Int = throw UnsupportedOperationException()

        override fun update(
          uri: Uri,
          values: ContentValues?,
          selection: String?,
          selectionArgs: Array<out String>?,
        ): Int = throw UnsupportedOperationException()
      }
    provider.attachInfo(app, ProviderInfo().apply { authority = pickerAuthority })
    ShadowContentResolver.registerProviderInternal(pickerAuthority, provider)
    return { Uri.parse("content://$pickerAuthority/${it.name}") }
  }

  private fun showChat(
    viewportWidth: Dp = 360.dp,
    viewportHeight: () -> Dp = { 400.dp },
    fontScale: () -> Float = { 1f },
    talkActive: Boolean = false,
    expectedMessageCount: Int? = null,
    onOpenSidebar: () -> Unit = {},
    onOpenProvidersModels: () -> Unit = {},
    useChatShell: Boolean = false,
    chatVisible: () -> Boolean = { true },
    currentViewportWidth: () -> Dp = { viewportWidth },
    displayFeatures: (() -> List<DisplayFeature>)? = null,
    viewportOffset: () -> IntOffset = { IntOffset.Zero },
    layoutDirection: () -> LayoutDirection = { LayoutDirection.Ltr },
    restorationTester: StateRestorationTester? = null,
    scene: AndroidScreenshotScene = AndroidScreenshotScene.Chat,
    savedStateHandle: SavedStateHandle = SavedStateHandle(),
  ): MainViewModel {
    val viewModel = MainViewModel(app, prefs, savedStateHandle)
    viewModelStore.put("chat", viewModel)
    viewModel.enterScreenshotFixtureMode(scene)
    val setContent = restorationTester?.let { it::setContent } ?: composeRule::setContent
    setContent {
      if (!chatVisible()) return@setContent
      val currentActivity = requireNotNull(LocalActivity.current)
      val ownedView = LocalView.current
      SideEffect {
        chatActivity = currentActivity
        chatRootView = generateSequence(ownedView) { it.parent as? View }.filterIsInstance<AbstractComposeView>().single()
      }
      if (scene == AndroidScreenshotScene.Branches) {
        val rootContext = rememberCompositionContext()
        val rootView = LocalView.current
        SideEffect {
          branchRootEffectJob = checkNotNull(rootContext.effectCoroutineContext[Job])
          branchRootView = generateSequence(rootView) { it.parent as? View }.filterIsInstance<AbstractComposeView>().single()
        }
      }
      if (useChatShell) {
        val activity = requireNotNull(LocalActivity.current)
        val view = LocalView.current
        val density = LocalDensity.current
        val imeBottom = WindowInsets.ime.getBottom(density)
        val safeBottom = WindowInsets.safeDrawing.getBottom(density)
        LaunchedEffect(activity) { WindowCompat.setDecorFitsSystemWindows(activity.window, false) }
        SideEffect {
          insetView = view
          observedBottomInsets = imeBottom to safeBottom
        }
      }
      DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale())) {
        CompositionLocalProvider(
          LocalLayoutDirection provides layoutDirection(),
          LocalChatImageDecodeDispatcher provides imageDecodeDispatcher,
        ) {
          ClawDesignTheme {
            renderedCanvasColor = ClawTheme.colors.canvas
            renderedSheetColor = ClawTheme.colors.surface
            renderedPopoverColor = ClawTheme.colors.surfaceRaised
            renderedDensity = LocalDensity.current
            Box(if (displayFeatures != null) Modifier.fillMaxSize() else Modifier, contentAlignment = AbsoluteAlignment.TopLeft) {
              // The default viewport models a portrait phone after its IME opens.
              Box(
                Modifier
                  .absoluteOffset { viewportOffset() }
                  .size(width = currentViewportWidth(), height = viewportHeight())
                  .background(ClawTheme.colors.canvas)
                  .clipToBounds()
                  .testTag("chat-viewport"),
              ) {
                if (useChatShell) {
                  val features = displayFeatures?.invoke().orEmpty()
                  val shell: @Composable (TabletopPaneBounds?) -> Unit = { panes ->
                    UnifiedChatShellScreen(
                      viewModel = viewModel,
                      showSidebarButton = true,
                      onOpenSidebar = onOpenSidebar,
                      onOpenDashboard = {},
                      onOpenGatewaySettings = {},
                      onOpenProvidersModels = onOpenProvidersModels,
                      allowDesktopHandoffPresentation = true,
                      tabletopPanes = panes,
                      features = features,
                    )
                  }
                  if (displayFeatures != null) {
                    FoldAwareContent(features = features, tabletopEnabled = true) { shell(it.tabletop) }
                  } else {
                    shell(null)
                  }
                } else {
                  ChatScreen(
                    viewModel = viewModel,
                    talkActive = talkActive,
                    showSidebarButton = true,
                    onOpenSidebar = onOpenSidebar,
                    onToggleTalk = {},
                    onOpenDashboard = {},
                    onOpenGatewaySettings = {},
                    onOpenProvidersModels = onOpenProvidersModels,
                  )
                }
              }
            }
          }
        }
      }
    }
    composeRule.waitUntil {
      // IO can publish after setContent idles; drain Android Main before reading ViewModel bridges.
      composeRule.runOnIdle {
        viewModel.chatCommands.value.size == 6 && !viewModel.chatHistoryLoading.value &&
          (if (expectedMessageCount == null) viewModel.chatMessages.value.size >= 24 else viewModel.chatMessages.value.size == expectedMessageCount)
      }
    }
    return viewModel
  }

  private fun openContextMenu(): SemanticsNodeInteraction {
    if (composeRule.onAllNodesWithContentDescription(nativeString("Chat actions")).fetchSemanticsNodes().isEmpty()) {
      composeRule.onNodeWithContentDescription(nativeString("Details")).performClick()
    }
    composeRule.onNodeWithContentDescription(nativeString("Chat actions")).assertIsDisplayed().performClick()
    return composeRule.onNodeWithText(nativeString("Context")).performScrollTo().assertIsDisplayed()
  }

  private fun openContextPicker() {
    openContextMenu().assertIsEnabled().performClick()
  }

  private fun openPermissionPicker() {
    composeRule.onNodeWithContentDescription(nativeString("Add attachment")).performClick()
    composeRule
      .onNodeWithContentDescription(nativeString("Permissions"))
      .performScrollTo()
      .assertIsDisplayed()
      .assertIsEnabled()
      .performClick()
  }

  private fun composerEditor() = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-viewport")))

  private fun assertComposerControlsVisible(
    talkActive: Boolean = false,
    thinkingLabel: String = nativeString("Low"),
    modelLabel: String = "GPT-5.2",
    primaryAction: String? = "Stop",
  ) {
    val viewport = composeRule.onNodeWithTag("chat-viewport").getUnclippedBoundsInRoot()
    val editorNode = composerEditor().assertIsDisplayed()
    val editor = editorNode.getUnclippedBoundsInRoot()
    assertTrue("Editor must retain a visible line: $editor inside $viewport", editor.bottom > editor.top)
    val compact = composeRule.onAllNodesWithContentDescription(nativeString("Details")).fetchSemanticsNodes().isNotEmpty()
    composeRule.onNodeWithContentDescription(nativeString("Permissions")).assertDoesNotExist()
    composeRule.onNodeWithContentDescription(nativeString("Context")).assertDoesNotExist()
    val settings =
      if (compact) listOf(composeRule.onNodeWithContentDescription(nativeString("Details")).assertIsDisplayed().assertHasClickAction()) else emptyList()
    val controls =
      settings +
        (listOfNotNull(primaryAction) + if (talkActive) listOf("End Talk") else emptyList()).map { label ->
          composeRule.onNodeWithContentDescription(nativeString(label)).assertIsDisplayed().assertHasClickAction()
        } +
        listOf(
          composeRule.onNodeWithContentDescription(nativeString("Add attachment")).assertIsDisplayed().assertHasClickAction(),
          composeRule
            .onNodeWithContentDescription(nativeString("Model"))
            .assertIsDisplayed()
            .assertHasClickAction()
            .assertTextEquals(modelLabel),
          composeRule
            .onNodeWithContentDescription(nativeString("Thinking"))
            .assertIsDisplayed()
            .assertHasClickAction()
            .assert(
              SemanticsMatcher.expectValue(
                SemanticsProperties.StateDescription,
                nativeString(
                  "\$selectedLabel, \$fastModeLabel: \$fastModeState",
                  thinkingLabel,
                  nativeString("Fast mode"),
                  nativeString("Off"),
                ),
              ),
            ),
        )
    val controlBounds = controls.map { it.getUnclippedBoundsInRoot() }.toMutableList()
    if (talkActive) {
      val mic = composeRule.onNode(hasContentDescription(nativeString("Mute microphone")) or hasContentDescription(nativeString("Unmute microphone")))
      mic.assertIsDisplayed().assertHasClickAction()
    }
    val primary = primaryAction?.let { composeRule.onNodeWithContentDescription(nativeString(it)).getUnclippedBoundsInRoot() }
    val dictation =
      composeRule.onNode(
        SemanticsMatcher("dictation control") { node ->
          node.config.getOrNull(SemanticsActions.OnClick)?.label == nativeString("Dictation")
        },
      )
    val voice =
      if (talkActive) {
        dictation.assertDoesNotExist()
        composeRule.onNodeWithContentDescription(nativeString("End Talk")).getUnclippedBoundsInRoot()
      } else {
        dictation.assertIsDisplayed().getUnclippedBoundsInRoot().also { controlBounds += it }
      }
    primary?.let {
      assertTrue("Voice stays before the primary action", voice.right <= it.left)
      assertEquals("Voice and the primary action stay together", voice.top.value, it.top.value, 1f)
    }
    controlBounds.forEach { bounds ->
      assertTrue("Every toolbar control stays below the full-width editor", bounds.top >= editor.bottom)
    }
    for ((index, first) in controlBounds.withIndex()) {
      for (second in controlBounds.drop(index + 1)) {
        assertTrue(
          "Touch targets must not overlap: $first and $second",
          first.right <= second.left || second.right <= first.left || first.bottom <= second.top || second.bottom <= first.top,
        )
      }
    }
    controlBounds.forEach { bounds ->
      val retainsTouchTarget =
        with(composeRule.density) {
          (bounds.right - bounds.left).roundToPx() >= 48.dp.roundToPx() &&
            (bounds.bottom - bounds.top).roundToPx() >= 48.dp.roundToPx()
        }
      assertTrue("Composer controls must retain their touch targets: $bounds inside $viewport", retainsTouchTarget)
    }
    for (bounds in listOf(editor) + controlBounds) {
      assertTrue("Composer control must stay below the viewport top", bounds.top >= viewport.top)
      assertTrue("Composer control must stay above the viewport bottom", bounds.bottom <= viewport.bottom)
      assertTrue("Composer control must stay inside the viewport's left edge", bounds.left >= viewport.left)
      assertTrue("Composer control must stay inside the viewport's right edge", bounds.right <= viewport.right)
    }
  }

  @Test
  fun typingInComposerDoesNotRecomposeChatScreen() {
    showChat(viewportWidth = 360.dp, viewportHeight = { 640.dp })
    val agents = ReflectionHelpers.getField<MutableStateFlow<List<GatewayAgentSummary>>>(runtime, "_gatewayAgents")
    var agentListReads = 0
    val backing = listOf(GatewayAgentSummary("main", "Atlas", null))
    val countingAgents =
      object : AbstractList<GatewayAgentSummary>() {
        override val size: Int get() = backing.size

        override fun get(index: Int): GatewayAgentSummary = backing[index]

        override fun iterator(): Iterator<GatewayAgentSummary> {
          agentListReads += 1
          return backing.iterator()
        }
      }
    composeRule.runOnIdle { agents.value = countingAgents }
    composeRule.waitForIdle()
    val readsBeforeTyping = agentListReads
    assertTrue("Expected initial ChatScreen composition to read gatewayAgents", readsBeforeTyping > 0)

    composerEditor().performTextReplacement("h")
    composerEditor().performTextReplacement("he")
    composerEditor().performTextReplacement("hel")
    composerEditor().performTextReplacement("hell")
    composerEditor().performTextReplacement("hello")
    composeRule.waitForIdle()

    composerEditor().assertTextEquals("hello")
    assertComposerControlsVisible(primaryAction = "Send")
    assertEquals(
      "Typing in the composer should not recompose ChatScreen",
      readsBeforeTyping,
      agentListReads,
    )
  }

  private fun setApplicationRuntime(value: NodeRuntime?) {
    NodeApp::class.java
      .getDeclaredField("runtimeInstance")
      .apply { isAccessible = true }
      .set(app, value)
  }
}
