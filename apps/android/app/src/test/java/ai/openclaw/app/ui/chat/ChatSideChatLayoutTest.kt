package ai.openclaw.app.ui.chat

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.ChatCacheScope
import ai.openclaw.app.chat.createChatController
import ai.openclaw.app.chat.emptyChatGatewayResponse
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w390dp-h844dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatSideChatLayoutTest {
  private val animationScale =
    object : MotionDurationScale {
      override val scaleFactor = 0f
    }

  @get:Rule val compose = createComposeRule(effectContext = animationScale)

  @Test
  fun contextTogglesWithoutReplacingTheParentDraft() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previous = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("side-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Chat)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val open = mutableStateOf(false)
    val draft = SideChatDraft("")
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("chat", model)
      model.enterScreenshotFixtureMode(AndroidScreenshotScene.Chat)
      val owner = model.captureChatShareOwner()
      model.chatComposerState.textDrafts[owner] = "Update the calendar"
      val child =
        scope.createChatController(
          cacheScope = { ChatCacheScope(model.activeGatewayStableId.value.orEmpty(), 1L) },
          requestGateway = { method, _ ->
            if (method == "chat.history") {
              """{"sessionId":"side-id","messages":[
              {"role":"user","content":"Book Studio 47 for Friday.","__openclaw":{"id":"parent","transcriptPosition":{"source":"s","rawSeq":1,"inherited":true}}},
              {"role":"user","content":"Which room did we pick?","__openclaw":{"id":"question","transcriptPosition":{"source":"s","rawSeq":2}}},
              {"role":"assistant","content":"Studio 47.","__openclaw":{"id":"answer","transcriptPosition":{"source":"s","rawSeq":3}}}
            ]}"""
            } else {
              emptyChatGatewayResponse(method)
            }
          },
        )
      child.load("agent:main:dashboard:side")
      compose.mainClock.autoAdvance = false
      compose.setContent {
        ClawDesignTheme {
          Box(Modifier.fillMaxSize().background(ClawTheme.colors.canvas).testTag("parent-chat")) {
            ChatScreen(model, false, true, {}, {}, {}, {})
          }
          if (open.value) ChatSideChatSheet(model, child, draft) { open.value = false }
        }
      }
      compose.waitUntil(10000) {
        compose.mainClock.advanceTimeByFrame()
        child.messages.value.size == 3 && model.chatMessages.value.isNotEmpty()
      }
      compose.mainClock.advanceTimeByFrame()
      compose.onNodeWithText("Update the calendar").assertIsDisplayed()
      capture("parent")
      compose.runOnIdle { open.value = true }
      val answer = compose.onNodeWithText("Studio 47.", useUnmergedTree = true)
      compose.mainClock.advanceTimeUntil { answer.isDisplayed() }
      answer.assertIsDisplayed()
      val parent = compose.onNodeWithText("Book Studio 47 for Friday.", useUnmergedTree = true)
      parent.assertDoesNotExist()
      capture("collapsed")
      compose.onNodeWithText("Show context").performClick()
      compose.mainClock.advanceTimeUntil { parent.isDisplayed() }
      parent.assertIsDisplayed()
      capture("expanded")
      compose.onNodeWithText("Hide context").performClick()
      compose.mainClock.advanceTimeUntil { !parent.isDisplayed() }
      parent.assertDoesNotExist()
      compose.onNodeWithContentDescription("Close").performClick()
      compose.mainClock.advanceTimeByFrame()
      compose.mainClock.advanceTimeUntil { !open.value }
      compose.mainClock.advanceTimeByFrame()
      assertTrue(!open.value)
      compose.onNodeWithText("Update the calendar").assertIsDisplayed()
      assertEquals("Update the calendar", model.chatComposerState.textDrafts[owner])
    } finally {
      compose.runOnUiThread { open.value = false }
      scope.cancel()
      models.clear()
      closeNodeRuntimeTestFixture(runtime)
      bindNodeRuntimeTestFixture(app, previous)
      AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    }
  }

  private fun capture(name: String) {
    val dir = System.getenv("OPENCLAW_MEDIA_PROOF_DIR") ?: return
    val node = if (name == "parent") compose.onNodeWithTag("parent-chat") else compose.onNode(isDialog())
    val image = node.captureToImage().asAndroidBitmap()
    File(dir, "$name.png").outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
  }
}
