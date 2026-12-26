package ai.openclaw.app.ui

import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.chat.ChatCacheScope
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.ui.chat.RichBlockWebViewCompatShadow
import ai.openclaw.app.ui.chat.RichBlockWebViewFeatureShadow
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Rect
import android.provider.Settings
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeWithVelocity
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.allViews
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.window.layout.DisplayFeature
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowInfoTrackerDecorator
import androidx.window.layout.WindowLayoutInfo
import com.google.mlkit.common.sdkinternal.MlKitContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.util.Collections
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(minSdk = 34, maxSdk = 34, qualifiers = "w1000dp-h1000dp-mdpi")
class RootScreenFoldTest {
  @get:Rule val composeRule = createComposeRule()
  private val restoration = StateRestorationTester(composeRule)

  private val layouts = MutableSharedFlow<WindowLayoutInfo>(replay = 1)
  private val activeCollections = mutableMapOf<Activity, Int>()
  private lateinit var view: View
  private lateinit var backDispatcher: OnBackPressedDispatcher
  private lateinit var focusManager: FocusManager
  private var direction by mutableStateOf(LayoutDirection.Ltr)
  private var viewportWidth by mutableStateOf(800.dp)

  @Before
  @SuppressLint("RestrictedApi") // Use WindowManager's own decorator boundary, not a production test hook.
  fun installWindowTracker() {
    WindowInfoTracker.overrideDecorator(
      object : WindowInfoTrackerDecorator {
        override fun decorate(tracker: WindowInfoTracker): WindowInfoTracker =
          object : WindowInfoTracker by tracker {
            override fun windowLayoutInfo(activity: Activity): Flow<WindowLayoutInfo> =
              flow {
                activeCollections[activity] = (activeCollections[activity] ?: 0) + 1
                try {
                  emitAll(layouts)
                } finally {
                  val count = checkNotNull(activeCollections[activity])
                  check(count > 0)
                  if (count == 1) {
                    activeCollections.remove(activity)
                  } else {
                    activeCollections[activity] = count - 1
                  }
                }
              }
          }
      },
    )
    val app = RuntimeEnvironment.getApplication()
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
  }

  @After
  @SuppressLint("RestrictedApi")
  fun resetWindowTracker() {
    WindowInfoTracker.reset()
  }

  @Test
  @Config(qualifiers = "w1000dp-h1000dp-mdpi")
  fun flatExpandedWindowShowsPermanentSidebar() {
    withRoot(completed = true, destination = HomeDestination.Chat, width = 1000.dp) {
      emit(emptyList())
      assertEquals("The mdpi fixture must expose a 1000dp window", 1000, view.width)
      val composer = composeRule.onNodeWithTag("chat-composer-surface").assertIsDisplayed()
      val sidebar = composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
      assertTrue("The destination must remain beside the sidebar", windowBounds(composer).left >= windowBounds(sidebar).right)
      composeRule.onNodeWithContentDescription("Show Sidebar").assertDoesNotExist()
      val editor = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-composer-surface")))
      editor.performClick().performTextReplacement("Expanded window draft")
      editor.assertIsFocused().assertTextEquals("Expanded window draft")
      composeRule.onNodeWithContentDescription("Settings").assertIsDisplayed().performClick()
      composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
      sidebar.assertIsDisplayed()
      composeRule.onNodeWithTag("sidebar-open-settings").assertDoesNotExist()
    }
  }

  @Test
  @Config(instrumentedPackages = ["androidx.webkit"], shadows = [RichBlockWebViewFeatureShadow::class, RichBlockWebViewCompatShadow::class])
  fun dashboardOffersBackToTheOpenFileBeforeReturningToChat() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      emit(emptyList())
      composeRule.onNodeWithContentDescription("Chat actions").performClick()
      composeRule.onNodeWithText("Dashboard").performClick()
      composeRule.waitForIdle()
      val webViews = view.rootView.allViews.filterIsInstance<WebView>()
      val dashboard = shadowOf(webViews.single { it.url.orEmpty().contains("/dashboard/") })
      composeRule.runOnIdle {
        backDispatcher.onBackPressed()
        assertTrue("Back did not reach the Dashboard", dashboard.lastEvaluatedJavascript.orEmpty().contains("openclaw:native-file-back"))
        dashboard.lastEvaluatedJavascriptCallback.onReceiveValue("false")
      }
      composeRule.onNodeWithText("Dashboard").assertIsDisplayed()
      composeRule.runOnIdle {
        backDispatcher.onBackPressed()
        dashboard.lastEvaluatedJavascriptCallback.onReceiveValue("true")
      }
      composeRule.onNodeWithContentDescription("Chat actions").assertIsDisplayed()
    }
  }

  @Test
  fun backClosesAnOpenKeyboardBeforeLeavingChat() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      val imm = shadowOf(view.context.getSystemService(InputMethodManager::class.java))
      val editor = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-composer-surface")))
      editor.performClick().performTextReplacement("Keep this draft")
      keyboard(320)
      assertTrue("The composer must have opened the keyboard", imm.isSoftInputVisible)
      // Robolectric has no keyboard Back callback, so this reaches the app first, as on a device
      // whose navigation callback outranks the keyboard's.
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.waitForIdle()
      assertFalse("Back must close the open keyboard", imm.isSoftInputVisible)
      editor.assertIsDisplayed().assertTextEquals("Keep this draft")
      keyboard(0)
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.onNodeWithTag("chat-composer-surface").assertDoesNotExist()
    }
  }

  @Test
  fun openingTheDrawerClosesTheKeyboardAndKeepsTheDraft() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      val imm = shadowOf(view.context.getSystemService(InputMethodManager::class.java))
      val editor = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-composer-surface")))
      val mainRoot = composeRule.onNode(isRoot() and hasAnyDescendant(hasTestTag("chat-composer-surface")))
      val openings =
        listOf<() -> Unit>(
          { composeRule.onNodeWithContentDescription("Show Sidebar").performClick() },
          { mainRoot.performTouchInput { swipeRight(startX = 5f, endX = 400f) } },
        )
      editor.performClick().performTextReplacement("Keep this draft")
      mainRoot.performTouchInput { down(Offset(5f, 300f)) }
      for (x in listOf(150f, 340f, 150f, 20f)) mainRoot.performTouchInput { moveTo(Offset(x, 300f), delayMillis = 100) }
      mainRoot.performTouchInput { up() }
      composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()
      editor.assertIsFocused().assertTextEquals("Keep this draft")
      assertTrue("A swipe dragged past halfway and back must keep the keyboard", imm.isSoftInputVisible)
      for (open in openings) {
        editor.performClick().performTextReplacement("Keep this draft")
        assertTrue("The composer must have opened the keyboard", imm.isSoftInputVisible)
        open()
        composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
        editor.assertIsNotFocused()
        assertFalse("The drawer must not open behind the keyboard", imm.isSoftInputVisible)
        composeRule.onNodeWithTag("sidebar-close").performClick()
        editor.assertIsDisplayed().assertTextEquals("Keep this draft")
      }
    }
  }

  @Test
  fun openingADrawerSearchResultEndsTheSearch() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      val imm = shadowOf(view.context.getSystemService(InputMethodManager::class.java))
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      composeRule.onNodeWithTag("sidebar-search-toggle").performClick()
      val search = composeRule.onNodeWithTag("sidebar-search")
      search.assertIsFocused()
      assertTrue("The magnifier must open the keyboard", imm.isSoftInputVisible)
      search.performTextReplacement("Android")
      openSearchResult("Android QA", "sidebar-drawer")
      composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()
      search.assertDoesNotExist()
      assertFalse("The keyboard must not stay open for a hidden field", imm.isSoftInputVisible)
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      composeRule.onNodeWithTag("sidebar-search-toggle").performClick()
      search.assertTextEquals("Search sessions", "")
      search.performTextReplacement("Android")
      composeRule.onNodeWithTag("sidebar-close").performClick()
      search.assertTextContains("Android").assertIsNotFocused()
      assertFalse(imm.isSoftInputVisible)
    }
  }

  @Test
  fun permanentSidebarKeepsTheSearchWithoutTakingFocusOnRestore() {
    withRoot(completed = true, destination = HomeDestination.Chat, width = 1000.dp) {
      composeRule.onNodeWithTag("sidebar-search-toggle").performClick()
      val search = composeRule.onNodeWithTag("sidebar-search")
      search.assertIsFocused().performTextReplacement("Android")
      openSearchResult("Android QA", "sidebar-permanent")
      search.assertIsDisplayed().assertTextContains("Android")
      restoration.emulateSavedInstanceStateRestore()
      search.assertIsDisplayed().assertTextContains("Android").assertIsNotFocused()
    }
  }

  @Test
  fun onboardingActionsAvoidTheHingeAndKeepDraftFocusAndBackNavigation() {
    withRoot(completed = false) {
      // No WindowLayoutInfo emission yet: onboarding must render normally.
      val action = composeRule.onNodeWithText("Continue").assertIsDisplayed()
      resize(1000.dp)
      action.assertIsDisplayed()
      composeRule.onNodeWithTag("sidebar-permanent").assertDoesNotExist()
      resize(800.dp)
      val original = windowBounds(action)
      val hinge = Rect(original.centerX() - 10, 0, original.centerX() + 10, view.height)
      assertTrue("The baseline action must cross the future hinge", Rect.intersects(original, hinge))
      emit(listOf(testFold(hinge)))
      assertClearOfHinge(action, hinge)
      action.performClick()
      composeRule.onNodeWithText("Set up manually").performClick()
      val input = composeRule.onNode(hasSetTextAction() and hasText("https://gateway.example.test"))
      input.performScrollTo().performClick().performTextReplacement("https://gateway.test:8443")
      val draft = composeRule.onNode(hasSetTextAction() and hasText("https://gateway.test:8443"))
      val editorId = draft.fetchSemanticsNode().id
      for (features in listOf(emptyList(), listOf(testFold(hinge)), emptyList())) {
        emit(features)
        draft.assertTextEquals("https://gateway.test:8443").assertIsFocused()
        assertEquals("Fold changes must keep the live input node", editorId, draft.fetchSemanticsNode().id)
      }
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.onNodeWithText("Set up manually").assertIsDisplayed().performClick()
      composeRule.onNode(hasSetTextAction() and hasText("https://gateway.test:8443")).performScrollTo().assertIsDisplayed()
    }
  }

  @Test
  fun gatewayTrustSuppressesExpandedNavigationUntilThePromptCloses() {
    lateinit var pending: MutableStateFlow<NodeRuntime.GatewayTrustPrompt?>
    withRoot(
      completed = true,
      width = 1000.dp,
      configureRuntime = { pending = ReflectionHelpers.getField(it, "_pendingGatewayTrust") },
    ) {
      composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
      composeRule.runOnIdle {
        pending.value =
          NodeRuntime.GatewayTrustPrompt(
            endpoint = GatewayEndpoint(stableId = "test-gateway", name = "Test gateway", host = "gateway.test", port = 443),
            fingerprintSha256 = "ab".repeat(32),
            auth = NodeRuntime.GatewayConnectAuth(token = null, bootstrapToken = null, password = null),
          )
      }
      for (width in listOf(840.dp, 839.dp, 1000.dp)) {
        resize(width)
        composeRule.onNodeWithText("Trust this gateway?").assertIsDisplayed()
        composeRule.onNodeWithTag("sidebar-permanent").assertDoesNotExist()
      }
      composeRule.runOnIdle { pending.value = null }
      composeRule.onNodeWithText("Trust this gateway?").assertDoesNotExist()
      composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Search settings").performTouchInput { click() }
      composeRule.onNodeWithContentDescription("Close search").assertIsDisplayed()
    }
  }

  @Test
  @Config(qualifiers = "w1000dp-h650dp-mdpi")
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun expandedWidthRoundTripPreservesAnOffTailLogicalGlyphAndExplicitFollowing() {
    val text = (1..80).joinToString("\n") { "Reading point $it: this earlier response must remain readable while navigation changes beside it." }
    withRoot(
      completed = true,
      destination = HomeDestination.Chat,
      configureRuntime = { runtime ->
        val controller = ReflectionHelpers.getField<ChatController>(runtime, "chat")
        val original =
          ReflectionHelpers.getField<suspend (String, String, String?) -> String>(controller, "requestGatewayForGateway")
        val requester: suspend (String, String, String?) -> String = { gatewayId, method, params ->
          val response = original(gatewayId, method, params)
          if (method == "chat.history") {
            val history = Json.parseToJsonElement(response).jsonObject
            val messages =
              history.getValue("messages").jsonArray.mapIndexed { index, message ->
                // Use the initial turn's final reply; earlier assistant rows are collapsed work.
                if (index == 23) JsonObject(message.jsonObject + ("content" to JsonPrimitive(text))) else message
              }
            JsonObject(history + ("messages" to JsonArray(messages))).toString()
          } else {
            response
          }
        }
        ReflectionHelpers.setField(controller, "requestGatewayForGateway", requester)
      },
    ) { model ->
      composeRule.runOnIdle { model.refreshChat() }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          !model.chatHistoryLoading.value && model.chatMessages.value.size >= 24 &&
            model.chatMessages.value.any { message ->
              message.role == "assistant" && message.content.any { it.type == "text" && it.text == text }
            }
        }
      }
      composeRule.runOnIdle {
        val syntheticMessages =
          model.chatMessages.value.filter { message ->
            message.role == "assistant" && message.content.any { it.type == "text" && it.text == text }
          }
        assertEquals("Load exactly one complete synthetic earlier response before scrolling", 1, syntheticMessages.size)
        val syntheticMessage = syntheticMessages.single()
        assertEquals(text, syntheticMessage.content.single().text)
        assertFalse("The synthetic earlier response must not be truncated", syntheticMessage.truncated)
      }
      val transcript = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex))
      transcript.performScrollToNode(hasText(text))
      val (initialText, initialLayout) = renderedText(text)
      val initialClip = transcript.fetchSemanticsNode().boundsInRoot
      assertTrue(
        "The reader fixture must span the viewport: node=${initialText.size}, layout=${initialLayout.size}, " +
          "lineCount=${initialLayout.lineCount}, viewport=$initialClip, " +
          "density=${initialLayout.layoutInput.density.density}, fontScale=${initialLayout.layoutInput.density.fontScale}",
        initialText.size.height > initialClip.height * 2,
      )
      val towardInterior = if (initialText.positionInRoot.y < initialClip.top) 100f else -100f
      transcript.performTouchInput { swipeWithVelocity(center, center + Offset(0f, towardInterior), endVelocity = 0f) }
      composeRule.waitForIdle()
      composeRule.onNodeWithContentDescription("Jump to latest").assertIsDisplayed()
      val clip = transcript.fetchSemanticsNode().boundsInRoot
      val before = renderedText(text)
      val character =
        text.indices.first { index ->
          val glyph = before.second.getBoundingBox(index).translate(before.first.positionInRoot)
          !text[index].isWhitespace() && glyph.width > 0f && glyph.height > 0f &&
            glyph.top >= clip.top && glyph.bottom <= clip.bottom
        }
      val originalGlyph = before.second.getBoundingBox(character).translate(before.first.positionInRoot)
      assertTrue("Read inside the old response, not its beginning or the live tail", character > 0 && character < text.lastIndex)
      val relativeY = originalGlyph.top - clip.top
      val session = model.chatSessionKey.value
      val messages = model.chatMessages.value
      for (width in listOf(840.dp, 1000.dp, 839.dp, 800.dp)) {
        resize(width)
        val currentClip = transcript.fetchSemanticsNode().boundsInRoot
        val after = renderedText(text)
        val glyph = after.second.getBoundingBox(character).translate(after.first.positionInRoot)
        assertEquals(text, after.second.layoutInput.text.text)
        assertEquals(session, model.chatSessionKey.value)
        assertEquals("Resizing must not replace or append history", messages, model.chatMessages.value)
        if (width == 840.dp) {
          assertTrue("The sidebar must narrow the real transcript", currentClip.width < clip.width)
          assertTrue("The same paragraph must actually reflow", after.second.lineCount > before.second.lineCount)
        }
        assertEquals("Keep the same logical reading point after reflow at $width", currentClip.top + relativeY, glyph.top, 1f)
        assertTrue(
          "The retained glyph must be fully visible at $width: $glyph inside $currentClip",
          glyph.width > 0f && glyph.height > 0f &&
            glyph.left >= currentClip.left && glyph.right <= currentClip.right &&
            glyph.top >= currentClip.top && glyph.bottom <= currentClip.bottom,
        )
        composeRule.onNodeWithContentDescription("Jump to latest").assertIsDisplayed()
      }
      composeRule.onNodeWithContentDescription("Jump to latest").performClick()
      composeRule.onNodeWithContentDescription("Jump to latest").assertDoesNotExist()
      for (width in listOf(1000.dp, 800.dp)) {
        resize(width)
        composeRule.onNodeWithContentDescription("Jump to latest").assertDoesNotExist()
        assertEquals(0f, transcript.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value(), 0f)
      }
    }
  }

  @Test
  fun authenticatedSettingsKeepSearchDraftAndReturnRouteAcrossFoldChanges() {
    withRoot(completed = true) {
      composeRule.onNodeWithContentDescription("Search settings").performClick()
      val search = composeRule.onNode(hasSetTextAction())
      search.performClick().performTextReplacement("Appearance")
      val editorId = search.fetchSemanticsNode().id
      val initial = windowBounds(search)
      val hinge = Rect(initial.centerX() - 10, 0, initial.centerX() + 10, view.height)
      for (features in listOf(listOf(testFold(hinge)), emptyList(), listOf(testFold(hinge)))) {
        emit(features)
        search.assertTextEquals("Appearance").assertIsFocused()
        assertEquals(editorId, search.fetchSemanticsNode().id)
        if (features.isNotEmpty()) assertClearOfHinge(search, hinge)
      }
      emit(emptyList())
      for (width in listOf(840.dp, 1000.dp, 839.dp, 800.dp, 1000.dp)) {
        resize(width)
        search.assertTextEquals("Appearance").assertIsFocused()
        assertEquals(editorId, search.fetchSemanticsNode().id)
        composeRule.onNodeWithTag("sidebar-permanent").assertDoesNotExist()
      }
      composeRule.onNodeWithContentDescription("Close search").performClick()
      composeRule.onNodeWithTag("sidebar-search-toggle").assertIsDisplayed()
      composeRule.onNodeWithText("Theme family").assertDoesNotExist()
    }
  }

  @Test
  fun tabletopUsesTheLowerPlaneWithoutReplacingTheFocusedDraft() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      val editor = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-composer-surface")))
      editor.performClick().performTextReplacement("Tabletop retained draft")
      editor.performTextInputSelection(TextRange(9, 17))
      val editorId = editor.fetchSemanticsNode().id
      val hinge = Rect(0, 600, view.width, 620)
      emit(listOf(testFold(hinge)))
      val bounds = windowBounds(editor)
      assertTrue("Tabletop must use the lower plane: editor=$bounds hinge=$hinge", bounds.top >= hinge.bottom)
      assertTrue(windowBounds(composeRule.onNodeWithContentDescription("Show Sidebar")).bottom <= hinge.top)
      val transcript = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex))
      assertTrue("The actual transcript stays above the fold", windowBounds(transcript).bottom <= hinge.top)
      for (label in listOf("Send", "Add attachment")) {
        val action = windowBounds(composeRule.onNodeWithContentDescription(label))
        assertTrue("The complete $label action stays below the fold: $action", action.top >= hinge.bottom && action.height() >= 48 && action.bottom <= view.height)
      }
      val voiceAction =
        windowBounds(
          composeRule.onNode(
            SemanticsMatcher("Voice input action") {
              it.config.contains(SemanticsActions.OnClick) && it.config[SemanticsActions.OnClick].label == "Dictation"
            },
          ),
        )
      assertTrue("The complete Voice input target stays below the fold", voiceAction.top >= hinge.bottom && voiceAction.height() >= 48)
      editor.assertIsFocused().assertTextEquals("Tabletop retained draft")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertEquals(TextRange(9, 17), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      composeRule.onRoot().performKeyInput { pressKey(Key.B) }
      editor.assertTextEquals("Tabletop b draft")
      emit(emptyList())
      editor.assertIsFocused().assertTextEquals("Tabletop b draft")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
    }
  }

  @Test
  fun sidebarLongPressDragReordersPages() {
    withRoot(completed = true, destination = HomeDestination.Chat) { model ->
      model.setSidebarPageOrder(listOf("agents"))
      model.setSidebarVisiblePages(model.sidebarPageOrder.value)
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      val row = composeRule.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("sidebar-drawer")))
      val initialOrder = model.sidebarPageOrder.value
      row.performTouchInput {
        down(center)
        advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1L)
        moveBy(Offset(0f, 1f))
        moveBy(Offset(0f, 60f))
      }
      val firstOrder = composeRule.runOnIdle { model.sidebarPageOrder.value }
      assertTrue("Accept the first held move", firstOrder.indexOf("agents") > initialOrder.indexOf("agents"))
      composeRule.onRoot().performTouchInput {
        moveBy(Offset(0f, 60f))
        up()
      }
      composeRule.runOnIdle {
        assertTrue("A held gesture can reorder more than once", model.sidebarPageOrder.value.indexOf("agents") > firstOrder.indexOf("agents"))
      }
    }
  }

  @Test
  fun sidebarSessionLongPressDragRequestsPinOnRelease() {
    val pinRequests = Collections.synchronizedList(mutableListOf<JsonObject>())
    var restoreRequest: () -> Unit = {}
    try {
      withRoot(
        completed = true,
        destination = HomeDestination.Chat,
        configureRuntime = { runtime ->
          val controller = ReflectionHelpers.getField<ChatController>(runtime, "chat")
          val requestField = ChatController::class.java.getDeclaredField("requestGateway").apply { isAccessible = true }

          @Suppress("UNCHECKED_CAST")
          val original = requestField.get(controller) as suspend (String, String?) -> String
          val request: suspend (String, String?) -> String = { method, params ->
            if (method == "sessions.patch") {
              val patch = Json.parseToJsonElement(requireNotNull(params)).jsonObject
              if ("pinned" in patch) pinRequests.add(patch)
            }
            original(method, params)
          }
          // Drag-to-pin writes a personal pin, so it needs a personal-pin connection and its request lease.
          ReflectionHelpers.getField<MutableStateFlow<PersonalSessionPinAccess>>(runtime, "personalSessionPinAccessState").value =
            PersonalSessionPinAccess.Verified(ownSessionsOnly = false)
          val leaseField = ChatController::class.java.getDeclaredField("captureRequestLease").apply { isAccessible = true }
          val originalLease = leaseField.get(controller)
          leaseField.set(
            controller,
            { _: ChatCacheScope? ->
              GatewaySession.RequestLease("fixture", advertisedCapabilities = setOf("personal-session-pins")) { method, params, _, enqueue ->
                enqueue {}
                request(method, params)
              }
            },
          )
          restoreRequest = {
            requestField.set(controller, original)
            leaseField.set(controller, originalLease)
          }
          requestField.set(controller, request)
        },
      ) { model ->
        composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
        composeRule.onNodeWithText("Recent").performScrollTo().performClick()
        val row = composeRule.onNodeWithText("Android QA").performScrollTo()
        val session = model.chatSessions.value.single { it.key == "discord:android" }
        val expectedPatch =
          buildJsonObject {
            put("key", session.key)
            session.ownerAgentId?.let { put("agentId", it) }
            put("pinned", true)
          }
        row.performTouchInput {
          down(center)
          advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1L)
          moveBy(Offset(0f, -1f))
          moveBy(Offset(0f, -60f))
        }
        composeRule.runOnIdle { assertEquals(emptyList<JsonObject>(), pinRequests.toList()) }
        composeRule.onRoot().performTouchInput { up() }
        composeRule.runOnIdle {
          assertEquals("Fresh gesture must request the exact pin; fixture throws, so this is not persistence", listOf(expectedPatch), pinRequests.toList())
        }
      }
    } finally {
      restoreRequest()
    }
  }

  @Test
  fun tabletopKeepsNativeDrawerDragsAndPredictiveBackAcrossPositiveRelocation() {
    withRoot(completed = true, destination = HomeDestination.Chat) { model ->
      model.setSidebarPageOrder(listOf("agents"))
      model.setSidebarVisiblePages(model.sidebarPageOrder.value)
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      val sheet = composeRule.onNodeWithTag("sidebar-drawer")
      val original = windowBounds(sheet)
      Settings.Global.putFloat(view.context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
      // The fixture's active Chat run has a perpetual frame animation; advance native settling explicitly.
      composeRule.mainClock.autoAdvance = false
      composeRule.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("sidebar-drawer"))).performTouchInput {
        down(center)
        moveBy(Offset(-80f, 0f), delayMillis = 32)
        moveBy(Offset(-40f, 0f), delayMillis = 32)
      }
      composeRule.mainClock.advanceTimeBy(32)
      val closing = windowBounds(sheet)
      assertTrue("A real native closing drag begins over a row before long press", closing.left < original.left && closing.right > 0)
      emit(listOf(testFold(Rect(0, 300, view.width, 320))))
      composeRule.mainClock.advanceTimeBy(160)
      val relocatedClosing = windowBounds(sheet)
      assertEquals("Y-only relocation keeps the real width", closing.width(), relocatedClosing.width())
      assertEquals("Relocation must not settle or reset the held native closing drag", closing.left, relocatedClosing.left)
      assertTrue(relocatedClosing.top >= 320)
      composeRule.onRoot().performTouchInput {
        moveBy(Offset(-260f, 0f), delayMillis = 32)
        up()
      }
      composeRule.mainClock.advanceTimeBy(1_000)
      composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()

      composeRule.onRoot().performTouchInput {
        down(Offset(2f, 400f))
        moveBy(Offset(80f, 0f), delayMillis = 32)
        moveBy(Offset(60f, 0f), delayMillis = 32)
      }
      composeRule.mainClock.advanceTimeBy(32)
      val opening = windowBounds(sheet)
      assertTrue("A real held opening drag must be between native anchors", opening.left < 0 && opening.right > 0)
      emit(listOf(testFold(Rect(0, 200, view.width, 220))))
      composeRule.mainClock.advanceTimeBy(160)
      val relocatedOpening = windowBounds(sheet)
      assertEquals(opening.width(), relocatedOpening.width())
      assertEquals("Relocation must not settle or reset the held native opening drag", opening.left, relocatedOpening.left)
      assertTrue(relocatedOpening.top >= 220)
      composeRule.onRoot().performTouchInput {
        moveBy(Offset(260f, 0f), delayMillis = 32)
        up()
      }
      composeRule.mainClock.advanceTimeBy(1_000)
      composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Close navigation menu").assertIsDisplayed()

      val closeButton = composeRule.onNodeWithTag("sidebar-close")
      val idleCloseHeight = closeButton.fetchSemanticsNode().boundsInRoot.height
      composeRule.runOnIdle {
        backDispatcher.dispatchOnBackStarted(BackEventCompat(0f, 400f, 0f, BackEventCompat.EDGE_LEFT))
        backDispatcher.dispatchOnBackProgressed(BackEventCompat(80f, 400f, 0.4f, BackEventCompat.EDGE_LEFT))
      }
      composeRule.mainClock.advanceTimeBy(32)
      val predictive = windowBounds(sheet)
      assertTrue("Predictive Back must visibly scale the real drawer content", closeButton.fetchSemanticsNode().boundsInRoot.height < idleCloseHeight)
      emit(listOf(testFold(Rect(0, 300, view.width, 320))))
      composeRule.mainClock.advanceTimeBy(160)
      val relocatedPredictive = windowBounds(sheet)
      assertEquals("Y-only relocation keeps the native sheet width", predictive.width(), relocatedPredictive.width())
      val relocatedCloseHeight = closeButton.fetchSemanticsNode().boundsInRoot.height
      assertTrue("Relocation must not clear active predictive scaling", relocatedCloseHeight < idleCloseHeight)
      composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Close navigation menu").assertIsDisplayed()
      composeRule.runOnIdle {
        backDispatcher.dispatchOnBackProgressed(BackEventCompat(160f, 400f, 0.7f, BackEventCompat.EDGE_LEFT))
      }
      composeRule.mainClock.advanceTimeBy(32)
      assertTrue("The same predictive gesture must accept further progress", closeButton.fetchSemanticsNode().boundsInRoot.height < relocatedCloseHeight)
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.mainClock.advanceTimeBy(1_000)
      composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      composeRule.mainClock.advanceTimeBy(1_000)
      composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.mainClock.advanceTimeBy(1_000)
      composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()
      Settings.Global.putFloat(view.context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
      composeRule.mainClock.advanceTimeBy(32)
      composeRule.mainClock.autoAdvance = true
    }
  }

  @Test
  fun tabletopKeepsSidebarSearchOwnerAndScrolledExpansion() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      emit(listOf(testFold(Rect(0, 400, view.width, 420))))
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      composeRule.onNodeWithText("Recent").performScrollTo().performClick()
      composeRule.onNodeWithText("Android QA").performScrollTo().assertIsDisplayed()
      val scroll = composeRule.onNode(hasScrollAction() and hasAnyAncestor(hasTestTag("sidebar-drawer")))
      val position = scroll.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()
      assertTrue("Exercise a truly scrolled expanded sidebar", position > 0f)
      emit(listOf(testFold(Rect(0, 420, view.width, 440))))
      assertEquals(position, scroll.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value())
      composeRule.onNodeWithText("Android QA").assertIsDisplayed()
      composeRule.onNodeWithTag("sidebar-search-toggle").performClick()
      val search = composeRule.onNodeWithTag("sidebar-search")
      search.performClick().performTextReplacement("retained search")
      search.performTextInputSelection(TextRange(9, 15))
      val editorId = search.fetchSemanticsNode().id
      for (folds in listOf(listOf(testFold(Rect(0, 300, view.width, 320))), emptyList())) {
        emit(folds)
        search.assertIsFocused().assertTextContains("retained search")
        assertEquals(editorId, search.fetchSemanticsNode().id)
        assertEquals(TextRange(9, 15), search.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      }
      composeRule.onRoot().performKeyInput { pressKey(Key.B) }
      search.assertIsFocused().assertTextContains("retained b")
      assertEquals(editorId, search.fetchSemanticsNode().id)
    }
  }

  @Test
  fun bookKeepsChatDraftAndFocusBesideTheSidebarAndReturnsToTheFlatDrawer() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      val editor = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-composer-surface")))
      editor.performClick().performTextReplacement("Keep this draft")
      editor.assertIsFocused()
      val editorId = editor.fetchSemanticsNode().id
      val focusedAfterMove = mutableListOf<Boolean>()
      val hinge = Rect(400, 0, 420, view.height)
      emit(listOf(testFold(hinge)))
      val sidebarSearch = composeRule.onNodeWithTag("sidebar-search-toggle").assertIsDisplayed()
      assertTrue(windowBounds(sidebarSearch).right <= hinge.left)
      assertTrue(windowBounds(editor).left >= hinge.right)
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      editor.assertTextEquals("Keep this draft")
      focusedAfterMove += editor.fetchSemanticsNode().config[SemanticsProperties.Focused]
      editor.assertIsFocused()
      composeRule.onRoot().performKeyInput { pressKey(Key.B) }
      editor.assertTextEquals("Keep this draftb")
      composeRule.onNodeWithTag("sidebar-close").assertDoesNotExist()
      emit(emptyList())
      editor.assertTextEquals("Keep this draftb")
      focusedAfterMove += editor.fetchSemanticsNode().config[SemanticsProperties.Focused]
      editor.assertIsFocused()
      composeRule.onRoot().performKeyInput { pressKey(Key.F) }
      editor.assertTextEquals("Keep this draftbf")
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      composeRule.onNodeWithContentDescription("Show Sidebar").performClick()
      composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      editor.assertIsDisplayed().assertTextEquals("Keep this draftbf")
      assertEquals("Keep editor focus through both reparentings", listOf(true, true), focusedAfterMove)
      editor.performTextInputSelection(TextRange(0, 4))
      for (width in listOf(840.dp, 1000.dp, 839.dp, 800.dp)) {
        resize(width)
        editor.assertIsFocused().assertTextEquals("Keep this draftbf")
        assertEquals(editorId, editor.fetchSemanticsNode().id)
        assertEquals(TextRange(0, 4), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
        if (width >= 840.dp) {
          val sidebar = composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
          val bounds = windowBounds(sidebar)
          for (bottom in listOf(320, 0)) {
            keyboard(bottom)
            assertEquals("IME must not change navigation allocation", bounds, windowBounds(sidebar))
            editor.assertIsFocused().assertTextEquals("Keep this draftbf")
            assertEquals(TextRange(0, 4), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
          }
        } else {
          composeRule.onNodeWithContentDescription("Show Sidebar").assertIsDisplayed()
          composeRule.onNodeWithTag("sidebar-permanent").assertDoesNotExist()
        }
      }
      composeRule.onRoot().performKeyInput { pressKey(Key.Z) }
      editor.assertTextEquals("z this draftbf")
    }
  }

  @Test
  fun bookKeepsUnsavedProfileSelectionFocusAndTypingAcrossRtlAndFlat() {
    withRoot(completed = true) { model ->
      val savedName = model.displayName.value
      composeRule.onNodeWithContentDescription("Open profile").performClick()
      val editor = composeRule.onNode(hasSetTextAction())
      editor.performClick().performTextReplacement("Unsaved device")
      editor.assertIsFocused()
      editor.performTextInputSelection(TextRange(8, 14))
      val editorId = editor.fetchSemanticsNode().id
      val hinge = Rect(400, 0, 420, view.height)
      emit(listOf(testFold(hinge)))
      editor.assertTextContains("Unsaved device").assertIsFocused()
      assertEquals(TextRange(8, 14), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertTrue(windowBounds(editor).left >= hinge.right)
      composeRule.onRoot().performKeyInput { pressKey(Key.B) }
      editor.assertTextContains("Unsaved b")
      composeRule.runOnIdle { direction = LayoutDirection.Rtl }
      editor.assertIsFocused()
      assertEquals(TextRange(9), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      assertTrue(windowBounds(editor).right <= hinge.left)
      composeRule.onRoot().performKeyInput { pressKey(Key.R) }
      editor.assertTextContains("Unsaved br")
      emit(emptyList())
      editor.assertIsFocused()
      assertEquals(editorId, editor.fetchSemanticsNode().id)
      composeRule.onRoot().performKeyInput { pressKey(Key.F) }
      editor.assertTextContains("Unsaved brf")
      editor.performTextInputSelection(TextRange(8, 11))
      for (width in listOf(840.dp, 839.dp, 1000.dp, 800.dp)) {
        resize(width)
        editor.assertIsFocused().assertTextContains("Unsaved brf")
        assertEquals(editorId, editor.fetchSemanticsNode().id)
        assertEquals(TextRange(8, 11), editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      }
      composeRule.onRoot().performKeyInput { pressKey(Key.Z) }
      editor.assertTextContains("Unsaved z")
      composeRule.runOnIdle {
        assertEquals("Layout changes must not save the draft", savedName, model.displayName.value)
        backDispatcher.onBackPressed()
      }
      composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
      composeRule.onNodeWithText("Save Profile").assertDoesNotExist()
    }
  }

  @Test
  fun bookDoesNotStealClearedOrTransferredFocusOrActivateHiddenSidebarInput() {
    withRoot(completed = true, destination = HomeDestination.Chat) {
      val editor = composeRule.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("chat-composer-surface")))
      val fold = listOf(testFold(Rect(400, 0, 420, view.height)))
      composeRule.runOnIdle { focusManager.clearFocus() }
      emit(fold)
      editor.assertIsNotFocused()
      emit(emptyList())
      editor.assertIsNotFocused()
      resize(1000.dp)
      editor.assertIsNotFocused()
      resize(800.dp)
      editor.assertIsNotFocused()
      editor.performClick().performTextReplacement("Do not refocus")
      composeRule.runOnIdle { focusManager.clearFocus() }
      emit(fold)
      editor.assertIsNotFocused()
      composeRule.onNodeWithTag("sidebar-search-toggle").performTouchInput { click() }
      val search = composeRule.onNodeWithTag("sidebar-search")
      editor.performClick().assertIsFocused()
      search.performClick().performTextReplacement("current intent")
      search.assertIsFocused()
      editor.assertIsNotFocused()
      composeRule.runOnIdle { direction = LayoutDirection.Rtl }
      search.assertIsFocused()
      editor.assertIsNotFocused()
      emit(emptyList())
      search.assertIsNotDisplayed().assertIsNotFocused()
      editor.assertIsNotFocused()
      emit(fold)
      search.assertIsNotFocused()
      editor.assertIsNotFocused()
      search.performClick().assertIsFocused()
      editor.performClick().assertIsFocused()
      emit(emptyList())
      editor.assertIsFocused()
      search.assertIsNotFocused()
      resize(1000.dp)
      editor.assertIsFocused()
      search.assertIsNotFocused()
      search.performClick().assertIsFocused()
      resize(800.dp)
      search.assertIsNotDisplayed().assertIsNotFocused()
      editor.assertIsNotFocused()
      resize(1000.dp)
      search.assertIsNotFocused()
      editor.assertIsNotFocused()
    }
  }

  @Test
  fun bookKeepsSidebarSearchAcrossModalMovesAndUsesOffCenterRtlPlanes() {
    withRoot(completed = true) {
      composeRule.onNodeWithTag("sidebar-open-settings").performClick()
      composeRule.onNodeWithTag("sidebar-search-toggle").performClick()
      val search = composeRule.onNodeWithTag("sidebar-search")
      search.performClick().performTextReplacement("retained search")
      val editorId = search.fetchSemanticsNode().id
      val focusedAfterMove = mutableListOf<Boolean>()
      val hinge = Rect(400, 0, 420, view.height)
      emit(listOf(testFold(hinge)))
      assertEquals(editorId, search.fetchSemanticsNode().id)
      search.assertTextContains("retained search")
      focusedAfterMove += search.fetchSemanticsNode().config[SemanticsProperties.Focused]
      assertTrue(windowBounds(search).right <= hinge.left)
      composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
      composeRule.runOnIdle { direction = LayoutDirection.Rtl }
      search.assertTextContains("retained search")
      focusedAfterMove += search.fetchSemanticsNode().config[SemanticsProperties.Focused]
      assertEquals(editorId, search.fetchSemanticsNode().id)
      assertTrue(windowBounds(search).left >= hinge.right)
      assertTrue(windowBounds(composeRule.onNodeWithContentDescription("Search settings")).right <= hinge.left)
      emit(emptyList())
      search.assertIsNotDisplayed().assertIsNotFocused()
      composeRule.onNodeWithTag("sidebar-open-settings").performClick()
      search.assertTextContains("retained search").assertIsDisplayed()
      assertEquals(editorId, search.fetchSemanticsNode().id)
      assertEquals("Keep search focus through the book and RTL transitions", listOf(true, true), focusedAfterMove)
      search.performClick().performTextInputSelection(TextRange(9, 15))
      resize(1000.dp)
      search.assertIsFocused().assertTextContains("retained search")
      assertEquals(TextRange(9, 15), search.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
      assertTrue("RTL navigation must use the physical right side", windowBounds(search).left >= 640)
      resize(800.dp)
      search.assertIsNotDisplayed().assertIsNotFocused()
      composeRule.onNodeWithTag("sidebar-open-settings").performClick()
      search.assertIsDisplayed().assertTextContains("retained search")
      assertEquals(editorId, search.fetchSemanticsNode().id)
      assertEquals(TextRange(9, 15), search.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
    }
  }

  @Test
  @Config(qualifiers = "w1000dp-h500dp-mdpi")
  fun bookKeepsExpansionScrollSelectionAndSettingsBackRoute() {
    withRoot(completed = true) {
      val hinge = Rect(400, 0, 420, view.height)
      emit(listOf(testFold(hinge)))
      composeRule.onNodeWithText("Recent").performScrollTo().performClick()
      composeRule.onNodeWithText("Android QA").performScrollTo().assertIsDisplayed()
      val sidebarScroll = hasScrollAction() and hasAnyAncestor(hasTestTag("sidebar-permanent") or hasTestTag("sidebar-drawer"))
      val scroll =
        composeRule
          .onNode(sidebarScroll)
          .fetchSemanticsNode()
          .config[SemanticsProperties.VerticalScrollAxisRange]
          .value()
      assertTrue("Exercise a genuinely scrolled sidebar", scroll > 0f)
      emit(emptyList())
      composeRule.onNodeWithTag("sidebar-open-settings").performClick()
      composeRule.onNodeWithText("Android QA").assertIsDisplayed()
      assertEquals(
        scroll,
        composeRule
          .onNode(sidebarScroll)
          .fetchSemanticsNode()
          .config[SemanticsProperties.VerticalScrollAxisRange]
          .value(),
      )
      emit(emptyList())
      for (width in listOf(1000.dp, 800.dp, 840.dp, 800.dp)) {
        resize(width)
        if (width < 840.dp) composeRule.onNodeWithTag("sidebar-open-settings").performClick()
        composeRule.onNodeWithText("Android QA").assertIsDisplayed()
        assertEquals(
          "Expanded sidebar state must survive width changes",
          scroll,
          composeRule
            .onNode(sidebarScroll)
            .fetchSemanticsNode()
            .config[SemanticsProperties.VerticalScrollAxisRange]
            .value(),
        )
      }
      emit(listOf(testFold(hinge)))
      assertEquals(
        scroll,
        composeRule
          .onNode(sidebarScroll)
          .fetchSemanticsNode()
          .config[SemanticsProperties.VerticalScrollAxisRange]
          .value(),
      )
      composeRule.onNode(hasText("Home") and hasAnyAncestor(hasTestTag("sidebar-permanent"))).performScrollTo().performClick()
      composeRule.onNodeWithTag("chat-composer-surface").assertIsDisplayed()
      composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Settings").assertIsDisplayed().performClick()
      composeRule
        .onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex))
        .performScrollToNode(hasText("Appearance"))
      composeRule.onNodeWithText("Appearance").performClick()
      composeRule.onNodeWithText("Theme family").assertIsDisplayed()
      emit(emptyList())
      emit(listOf(testFold(hinge)))
      composeRule.runOnIdle { backDispatcher.onBackPressed() }
      composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
      composeRule.onNodeWithText("Theme family").assertDoesNotExist()
      composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
    }
  }

  @Test
  fun permanentModeCancelsOpeningAndClosingDrawerAnimationsWithoutStrandingBack() {
    withRoot(completed = true) { model ->
      for (expandedWindow in listOf(false, true)) {
        composeRule.runOnIdle { model.requestHomeDestination(HomeDestination.Settings) }
        composeRule.waitForIdle()
        Settings.Global.putFloat(view.context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
        composeRule.mainClock.autoAdvance = false
        composeRule.onNodeWithTag("sidebar-open-settings").performClick()
        composeRule.mainClock.advanceTimeBy(32)
        setPermanentSidebar(expandedWindow, visible = true)
        composeRule.mainClock.autoAdvance = true
        composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Close navigation menu").assertDoesNotExist()
        composeRule.onNodeWithTag("sidebar-drawer").assertIsNotDisplayed()
        composeRule.runOnIdle { backDispatcher.onBackPressed() }
        composeRule.onNodeWithContentDescription("Search settings").assertDoesNotExist()
        setPermanentSidebar(expandedWindow, visible = false)
        composeRule.onNodeWithTag("sidebar-open-overview").performClick()
        composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Close navigation menu").assertIsDisplayed()
        composeRule.mainClock.autoAdvance = false
        composeRule.onNodeWithTag("sidebar-close").performClick()
        composeRule.mainClock.advanceTimeBy(32)
        setPermanentSidebar(expandedWindow, visible = true)
        composeRule.mainClock.autoAdvance = true
        composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
        composeRule.onNodeWithTag("sidebar-drawer").assertIsNotDisplayed()
        Settings.Global.putFloat(view.context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
        composeRule.onNode(hasText("Home") and hasAnyAncestor(hasTestTag("sidebar-permanent"))).performTouchInput { click() }
        composeRule.onNodeWithTag("chat-composer-surface").assertIsDisplayed()
        setPermanentSidebar(expandedWindow, visible = false)
        composeRule.runOnIdle { backDispatcher.onBackPressed() }
        composeRule.onNodeWithTag("sidebar-open-overview").assertIsDisplayed()
      }
    }
  }

  @Test
  fun permanentModeInterruptsPredictiveDrawerBackWithoutInterceptingPaneTapsOrRouteBack() {
    withRoot(completed = true) {
      for (expandedWindow in listOf(false, true)) {
        composeRule.onNodeWithTag("sidebar-open-settings").performClick()
        composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Close navigation menu").assertIsDisplayed()
        composeRule.runOnIdle {
          backDispatcher.dispatchOnBackStarted(BackEventCompat(0f, 300f, 0f, BackEventCompat.EDGE_LEFT))
          backDispatcher.dispatchOnBackProgressed(BackEventCompat(80f, 300f, 0.4f, BackEventCompat.EDGE_LEFT))
        }
        setPermanentSidebar(expandedWindow, visible = true)
        composeRule.runOnIdle { backDispatcher.dispatchOnBackCancelled() }
        val inactiveSheet = composeRule.onNodeWithTag("sidebar-drawer").assertIsNotDisplayed()
        assertTrue("The inactive sheet must retain real measured anchors", windowBounds(inactiveSheet).width() > 0)
        composeRule.onNodeWithContentDescription("Close navigation menu").assertDoesNotExist()
        composeRule.onNodeWithContentDescription("Open profile").performTouchInput { click() }
        composeRule.onNodeWithText("Save Profile").assertIsDisplayed()
        composeRule.runOnIdle { backDispatcher.onBackPressed() }
        composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
        setPermanentSidebar(expandedWindow, visible = false)
        composeRule.onNodeWithTag("sidebar-open-settings").performClick()
        composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
        composeRule.runOnIdle {
          backDispatcher.dispatchOnBackStarted(BackEventCompat(0f, 300f, 0f, BackEventCompat.EDGE_LEFT))
          backDispatcher.dispatchOnBackProgressed(BackEventCompat(80f, 300f, 0.4f, BackEventCompat.EDGE_LEFT))
          backDispatcher.onBackPressed()
        }
        composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()
        composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
      }
    }
  }

  @Test
  fun bookUsesSeparatingFlatButKeepsOrdinaryFlatAndUnusablePanesInFallback() {
    withRoot(completed = true) {
      val hinge = Rect(400, 0, 420, view.height)
      emit(listOf(testFold(hinge, state = FoldingFeature.State.FLAT)))
      composeRule.onNodeWithTag("sidebar-permanent").assertIsDisplayed()
      assertEquals(hinge.left, windowBounds(composeRule.onNodeWithTag("sidebar-permanent")).right)
      emit(listOf(testFold(Rect(300, 0, 300, view.height))))
      assertEquals("Use the actual plane even below the modal drawer's maximum width", 300, windowBounds(composeRule.onNodeWithTag("sidebar-permanent")).right)
      emit(listOf(testFold(hinge, separating = false, state = FoldingFeature.State.FLAT)))
      composeRule.onNodeWithTag("sidebar-permanent").assertDoesNotExist()
      composeRule.onNodeWithTag("sidebar-open-settings").assertIsDisplayed()
      for (bounds in listOf(Rect(250, 0, 270, view.height), Rect(690, 0, 710, view.height), Rect(0, 400, view.width, 420))) {
        emit(listOf(testFold(bounds)))
        composeRule.onNodeWithTag("sidebar-permanent").assertDoesNotExist()
        assertClearOfHinge(composeRule.onNodeWithTag("sidebar-open-settings"), bounds)
      }
    }
  }

  @Test
  fun permanentTransitionCancelsHeldSidebarDragAndRestoresCompactDrawerGestures() {
    withRoot(completed = true) { model ->
      for (expandedWindow in listOf(false, true)) {
        composeRule.onNodeWithTag("sidebar-open-settings").performClick()
        val order = model.sidebarPageOrder.value
        composeRule.onNode(hasText("Home") and hasAnyAncestor(hasTestTag("sidebar-drawer"))).performTouchInput {
          down(center)
          advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1L)
          moveBy(Offset(0f, 1f))
        }
        setPermanentSidebar(expandedWindow, visible = true)
        composeRule.onRoot().performTouchInput {
          moveBy(Offset(0f, 130f))
          up()
        }
        composeRule.runOnIdle { assertEquals("A stale drag must not reorder the new host", order, model.sidebarPageOrder.value) }
        setPermanentSidebar(expandedWindow, visible = false)
        composeRule.onNodeWithTag("sidebar-open-settings").performClick()
        composeRule.onNodeWithTag("sidebar-close").assertIsDisplayed()
        composeRule.onNodeWithTag("sidebar-drawer").performTouchInput { swipeLeft() }
        composeRule.onNodeWithTag("sidebar-close").assertIsNotDisplayed()
        composeRule.onNodeWithContentDescription("Search settings").assertIsDisplayed()
      }
    }
  }

  @Test
  fun activityReplacementCancelsOldCollectionAndWaitsForTheNewLifecycle() {
    val first = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val second = Robolectric.buildActivity(ComponentActivity::class.java).create()
    var activity by mutableStateOf(first.get())
    var siblingEnabled by mutableStateOf(false)
    var observed = emptyList<DisplayFeature>()
    var siblingObserved = emptyList<DisplayFeature>()
    try {
      composeRule.setContent {
        CompositionLocalProvider(LocalActivity provides activity, LocalLifecycleOwner provides activity) {
          val features = rememberWindowDisplayFeatures()
          SideEffect { observed = features }
          if (siblingEnabled) {
            val siblingFeatures = rememberWindowDisplayFeatures()
            SideEffect { siblingObserved = siblingFeatures }
          }
        }
      }
      composeRule.runOnIdle { assertEquals(mapOf(first.get() to 1), activeCollections) }
      val fold = testFold(Rect(490, 0, 510, 1000))
      emit(listOf(fold))
      composeRule.runOnIdle { assertEquals(listOf(fold), observed) }
      composeRule.runOnIdle { siblingEnabled = true }
      composeRule.runOnIdle {
        assertEquals(mapOf(first.get() to 2), activeCollections)
        assertEquals(listOf(fold), observed)
        assertEquals(listOf(fold), siblingObserved)
      }
      composeRule.runOnIdle { siblingEnabled = false }
      composeRule.runOnIdle { assertEquals(mapOf(first.get() to 1), activeCollections) }
      val updatedFold = testFold(Rect(590, 0, 610, 1000))
      emit(listOf(updatedFold))
      composeRule.runOnIdle {
        assertEquals(listOf(updatedFold), observed)
        assertEquals(listOf(fold), siblingObserved)
      }
      composeRule.runOnIdle {
        first.pause().stop()
      }
      composeRule.runOnIdle { assertTrue(activeCollections.isEmpty()) }
      composeRule.runOnIdle { first.start().resume() }
      composeRule.runOnIdle {
        assertEquals(mapOf(first.get() to 1), activeCollections)
        assertEquals(listOf(updatedFold), observed)
      }
      composeRule.runOnIdle { activity = second.get() }
      composeRule.runOnIdle {
        assertTrue("The stopped replacement must not collect", activeCollections.isEmpty())
        assertTrue("Do not retain old-Activity features while awaiting an emission", observed.isEmpty())
        first.pause().stop().destroy()
        second.start().resume()
      }
      composeRule.runOnIdle { assertEquals(mapOf(second.get() to 1), activeCollections) }
      emit(emptyList())
      composeRule.runOnIdle {
        assertTrue(observed.isEmpty())
        second.pause().stop().destroy()
      }
      composeRule.runOnIdle { assertTrue(activeCollections.isEmpty()) }
    } finally {
      if (!first.get().isDestroyed) first.pause().stop().destroy()
      if (!second.get().isDestroyed) second.pause().stop().destroy()
    }
  }

  private fun openSearchResult(
    title: String,
    sidebarTag: String,
  ) {
    val result = hasText(title) and hasAnyAncestor(hasTestTag(sidebarTag))
    composeRule.waitUntil { composeRule.onAllNodes(result).fetchSemanticsNodes().isNotEmpty() }
    composeRule.onNode(result).performClick()
  }

  private fun emit(features: List<DisplayFeature>) {
    composeRule.runOnIdle { assertTrue(layouts.tryEmit(WindowLayoutInfo(features))) }
    if (!composeRule.mainClock.autoAdvance) composeRule.mainClock.advanceTimeBy(32)
    composeRule.waitForIdle()
  }

  private fun withRoot(
    completed: Boolean,
    destination: HomeDestination = HomeDestination.Settings,
    width: Dp = 800.dp,
    configureRuntime: (NodeRuntime) -> Unit = {},
    verify: (MainViewModel) -> Unit,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs = SecurePrefs(app, app.getSharedPreferences("root-fold-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    prefs.setOnboardingCompleted(completed)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    try {
      configureRuntime(runtime)
      if (!completed) MlKitContext.initializeIfNeeded(RuntimeEnvironment.getApplication())
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("root-fold", model)
      ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(model, "runtimeRef").value = runtime
      if (completed) model.requestHomeDestination(destination)
      viewportWidth = width
      restoration.setContent {
        val activity = requireNotNull(LocalActivity.current)
        view = LocalView.current
        focusManager = LocalFocusManager.current
        backDispatcher = requireNotNull(LocalOnBackPressedDispatcherOwner.current).onBackPressedDispatcher
        LaunchedEffect(activity) { WindowCompat.setDecorFitsSystemWindows(activity.window, false) }
        CompositionLocalProvider(LocalLayoutDirection provides direction) {
          Box(Modifier.fillMaxSize(), contentAlignment = AbsoluteAlignment.TopLeft) {
            Box(Modifier.width(viewportWidth).fillMaxHeight().testTag("root-viewport")) {
              RootScreen(model)
            }
          }
        }
      }
      composeRule.waitForIdle()
      val rootId = composeRule.onRoot().fetchSemanticsNode().id
      val host = composeRule.onNode(SemanticsMatcher("original activity content root") { it.id == rootId })
      val originalRoot = host.getUnclippedBoundsInRoot()
      val viewportBounds = composeRule.onNodeWithTag("root-viewport").getUnclippedBoundsInRoot()
      assertEquals(width, viewportBounds.right - viewportBounds.left)
      verify(model)
      assertEquals("Only the pane may move, never the window host", originalRoot, host.getUnclippedBoundsInRoot())
    } finally {
      try {
        models.clear()
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }
  }

  private fun resize(width: Dp) {
    val viewport = composeRule.onNodeWithTag("root-viewport")
    val id = viewport.fetchSemanticsNode().id
    val before = viewport.getUnclippedBoundsInRoot()
    composeRule.runOnIdle { viewportWidth = width }
    if (!composeRule.mainClock.autoAdvance) composeRule.mainClock.advanceTimeBy(32)
    val after = viewport.getUnclippedBoundsInRoot()
    assertEquals("Resize must change real parent constraints", width, after.right - after.left)
    assertEquals(before.left, after.left)
    assertEquals(before.top, after.top)
    assertEquals(before.bottom - before.top, after.bottom - after.top)
    assertEquals("Resize must not replace the mounted host", id, viewport.fetchSemanticsNode().id)
  }

  private fun setPermanentSidebar(
    expandedWindow: Boolean,
    visible: Boolean,
  ) {
    if (expandedWindow) {
      resize(if (visible) 1000.dp else 800.dp)
    } else {
      emit(if (visible) listOf(testFold(Rect(400, 0, 420, view.height))) else emptyList())
    }
  }

  private fun keyboard(bottom: Int) {
    composeRule.runOnIdle {
      ViewCompat.dispatchApplyWindowInsets(
        view,
        WindowInsetsCompat
          .Builder()
          .setInsets(WindowInsetsCompat.Type.navigationBars(), Insets.of(0, 0, 0, 24))
          .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, bottom))
          .setVisible(WindowInsetsCompat.Type.ime(), bottom > 0)
          .build(),
      )
    }
    composeRule.waitForIdle()
  }

  private fun renderedText(text: String): Pair<SemanticsNode, TextLayoutResult> {
    val node = composeRule.onNodeWithText(text, useUnmergedTree = true)
    val layouts = mutableListOf<TextLayoutResult>()
    node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
    return node.fetchSemanticsNode() to layouts.single()
  }

  private fun windowBounds(node: SemanticsNodeInteraction): Rect {
    val bounds = node.getUnclippedBoundsInRoot()
    val offset = IntArray(2).also(view::getLocationInWindow)
    val density = view.resources.displayMetrics.density
    return Rect(
      (bounds.left.value * density).toInt() + offset[0],
      (bounds.top.value * density).toInt() + offset[1],
      (bounds.right.value * density).toInt() + offset[0],
      (bounds.bottom.value * density).toInt() + offset[1],
    )
  }

  private fun assertClearOfHinge(
    node: SemanticsNodeInteraction,
    hinge: Rect,
  ) {
    node.assertIsDisplayed()
    val bounds = windowBounds(node)
    assertNotEquals("The witness must have real geometry", 0, bounds.width())
    assertFalse("Interactive content overlaps the separating hinge: content=$bounds hinge=$hinge", Rect.intersects(bounds, hinge))
  }
}
