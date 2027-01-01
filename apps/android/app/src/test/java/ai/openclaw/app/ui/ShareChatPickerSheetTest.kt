package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.isLocalChatKey
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.activity.ComponentDialog
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import com.google.mlkit.common.sdkinternal.MlKitContext
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import org.robolectric.util.ReflectionHelpers

/** Real shell, ViewModel and runtime: shared content reaches only the chat picked in the sheet. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w412dp-h820dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ShareChatPickerSheetTest {
  @get:Rule val composeRule = createComposeRule()
  private val store = ViewModelStore()
  private val mounted = mutableStateOf(true)
  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private lateinit var model: MainViewModel
  private var originalRuntime: NodeRuntime? = null
  private var originalAnimatorScale: String? = null

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    app.chatShareDraftQueue.clear()
    MlKitContext.initializeIfNeeded(app)
    // The shell's repeating animations would otherwise keep Compose from ever going idle.
    originalAnimatorScale = Settings.Global.getString(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE)
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    val prefs = SecurePrefs(app, app.getSharedPreferences("share-chat-picker", Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Chat)
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    originalRuntime = app.peekRuntime()
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle())
    store.put("share", model)
    model.enterScreenshotFixtureMode(AndroidScreenshotScene.Chat)
    composeRule.setContent {
      if (mounted.value) ClawDesignTheme { ShellScreen(viewModel = model) }
    }
  }

  @After
  fun tearDown() {
    composeRule.runOnIdle { mounted.value = false }
    store.clear()
    app.chatShareDraftQueue.clear()
    bindNodeRuntimeTestFixture(app, originalRuntime)
    closeNodeRuntimeTestFixture(runtime)
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    Settings.Global.putString(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalAnimatorScale)
  }

  @Test
  fun searchedThreadReceivesTheShareInsteadOfTheOpenChat() {
    val open = model.captureChatShareOwner()
    val target = model.chatSessions.value.first { it.key != open.sessionKey }
    val title = sessionPresentationTitle(target) { "Main thread" }
    share("Meeting notes")

    composeRule.onNode(hasSetTextAction() and hasAnyAncestor(isDialog())).performTextReplacement(title)
    composeRule.waitUntil { rowExists(title) }
    composeRule.onNode(row(title)).performClick()

    composeRule.waitUntil { composeRule.runOnIdle { model.chatShareDrafts.value.isEmpty() } }
    composeRule.onNodeWithText("Choose a thread").assertDoesNotExist()
    composeRule.runOnIdle {
      assertEquals(target.key, model.chatSessionKey.value)
      assertEquals("Meeting notes", model.chatComposerState.textDrafts[model.captureChatShareOwner()])
      assertTrue(model.chatComposerState.textDrafts[open].isNullOrEmpty())
    }
  }

  @Test
  fun mainChatIsOfferedAndReceivesTheShare() {
    val original = ReflectionHelpers.getField<suspend (String, String?) -> String>(runtime.chat, "requestGateway")
    val request: suspend (String, String?) -> String = { method, params ->
      if (method == "sessions.list") {
        // The second chat was started on a phone and has no title yet, so it must not pass for the main chat.
        """{"sessions":[{"key":"$MAIN_KEY","agentId":"main","updatedAt":1700000000000},{"key":"agent:main:android-untitled","agentId":"main","updatedAt":1700000001000}]}"""
      } else {
        original(method, params)
      }
    }
    val scopedRequest: suspend (String, String, String?) -> String = { _, method, params -> request(method, params) }
    ReflectionHelpers.setField(runtime.chat, "requestGateway", request)
    ReflectionHelpers.setField(runtime.chat, "requestGatewayForGateway", scopedRequest)
    val open = model.captureChatShareOwner()
    share("Meeting notes")

    composeRule.waitUntil { rowExists("Main chat") }
    composeRule.onNode(row("Main chat")).performClick()

    composeRule.waitUntil { composeRule.runOnIdle { model.chatShareDrafts.value.isEmpty() } }
    composeRule.runOnIdle {
      assertEquals(MAIN_KEY, model.chatSessionKey.value)
      assertEquals("Meeting notes", model.chatComposerState.textDrafts[model.captureChatShareOwner()])
      assertTrue(model.chatComposerState.textDrafts[open].isNullOrEmpty())
    }
  }

  @Test
  fun threadsAreCalledMissingOnlyAfterTheGatewaySaidSo() {
    val sessions = ReflectionHelpers.getField<MutableStateFlow<List<ChatSessionEntry>>>(runtime.chat, "presentedSessions")
    val rosterRead = ReflectionHelpers.getField<MutableStateFlow<Boolean?>>(runtime.chat, "sessionRosterReadMutable")
    share("Meeting notes")
    composeRule.waitUntil { rosterRead.value == true }

    composeRule.runOnIdle {
      sessions.value = emptyList()
      rosterRead.value = null
    }
    composeRule.onNodeWithText("Loading threads…").assertExists()
    composeRule.onNodeWithText("No threads yet").assertDoesNotExist()

    composeRule.runOnIdle { rosterRead.value = true }
    composeRule.onNodeWithText("No threads yet").assertExists()

    // The open chat is known before the other threads are.
    composeRule.runOnIdle {
      sessions.value = listOf(ChatSessionEntry(key = MAIN_KEY, updatedAtMs = 1_700_000_000_000))
      rosterRead.value = null
    }
    composeRule.onNodeWithText("Loading threads…").assertExists()

    composeRule.runOnIdle { rosterRead.value = false }
    composeRule.onNodeWithText("No threads yet").assertDoesNotExist()
    composeRule.onNodeWithTag("share-retry-threads").performClick()
    composeRule.waitUntil { composeRule.runOnIdle { sessions.value.size > 1 } }
    composeRule.onNodeWithTag("share-retry-threads").assertDoesNotExist()
  }

  @Test
  fun newChatReceivesTheShareWithoutAConnection() {
    val open = model.captureChatShareOwner()
    composeRule.runOnIdle { runtime.disconnect() }
    share("Meeting notes")

    composeRule.onNodeWithTag("share-new-chat").performClick()

    composeRule.waitUntil { composeRule.runOnIdle { model.chatShareDrafts.value.isEmpty() } }
    composeRule.onNodeWithText("Choose a thread").assertDoesNotExist()
    composeRule.runOnIdle {
      assertTrue(isLocalChatKey(model.chatSessionKey.value))
      assertEquals("Meeting notes", model.chatComposerState.textDrafts[model.captureChatShareOwner()])
      assertTrue(model.chatComposerState.textDrafts[open].isNullOrEmpty())
    }
  }

  @Test
  fun newChatKeepsTheShareWhenNoChatCanOpen() {
    val open = model.captureChatShareOwner()
    val creating = ReflectionHelpers.getField<MutableStateFlow<Boolean>>(runtime.chat, "_isCreatingSession")
    share("Meeting notes")

    creating.value = true
    composeRule.onNodeWithTag("share-new-chat").performClick()
    composeRule.onNodeWithText("Could not start a new chat. Try again.").assertExists()
    composeRule.runOnIdle {
      assertEquals(open.sessionKey, model.chatSessionKey.value)
      assertEquals("Meeting notes", model.shareAwaitingChat.value?.text)
    }

    creating.value = false
    composeRule.onNodeWithTag("share-new-chat").performClick()
    composeRule.waitUntil { composeRule.runOnIdle { model.chatShareDrafts.value.isEmpty() } }
    composeRule.runOnIdle { assertEquals("Meeting notes", model.chatComposerState.textDrafts[model.captureChatShareOwner()]) }
  }

  @Test
  fun disconnectedShareCanStillGoToTheCurrentThread() {
    share("Meeting notes")
    composeRule.onNodeWithTag("share-current-chat").assertDoesNotExist()

    composeRule.runOnIdle { runtime.disconnect() }
    composeRule.waitUntil { composeRule.onAllNodes(hasTestTag("share-current-chat")).fetchSemanticsNodes().size == 1 }
    val open = composeRule.runOnIdle { model.captureChatShareOwner() }
    composeRule.onNodeWithTag("share-current-chat").performClick()

    composeRule.waitUntil { composeRule.runOnIdle { model.chatShareDrafts.value.isEmpty() } }
    composeRule.onNodeWithText("Choose a thread").assertDoesNotExist()
    composeRule.runOnIdle { assertEquals("Meeting notes", model.chatComposerState.textDrafts[open]) }
  }

  @Test
  fun backDiscardsTheShareAndLeavesTheOpenChatAlone() {
    val open = model.captureChatShareOwner()
    share("Meeting notes")

    composeRule.runOnUiThread { (ShadowDialog.getLatestDialog() as ComponentDialog).onBackPressedDispatcher.onBackPressed() }

    composeRule.waitUntil { composeRule.runOnIdle { model.chatShareDrafts.value.isEmpty() } }
    composeRule.runOnIdle {
      assertNull(model.shareAwaitingChat.value)
      assertEquals(open, model.captureChatShareOwner())
      assertTrue(model.chatComposerState.textDrafts[open].isNullOrEmpty())
    }
  }

  private fun share(text: String) {
    composeRule.runOnIdle {
      assertTrue(model.handleShareLaunchIntent(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)))
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.shareAwaitingChat.value != null } }
    composeRule.onNodeWithText("Choose a thread").assertExists()
    composeRule.onNodeWithText(text).assertExists()
  }

  private fun row(title: String) = hasText(title) and hasClickAction() and !hasSetTextAction() and hasAnyAncestor(isDialog())

  private fun rowExists(title: String): Boolean = composeRule.onAllNodes(row(title)).fetchSemanticsNodes().size == 1

  private companion object {
    const val MAIN_KEY = "agent:main:main"
  }
}
