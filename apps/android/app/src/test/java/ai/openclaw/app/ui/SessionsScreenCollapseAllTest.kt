package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.closeNodeRuntimeTestFixture
import android.content.Context
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class SessionsScreenCollapseAllTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun collapseAllClosesNestedThreadsAndExpandAllReopensThem() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previousRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("threads-collapse-all-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    val sessions =
      """{"sessions":[{"key":"agent:main:trip","label":"Trip","updatedAt":2},{"key":"agent:main:subagent:hotels","label":"Hotels","updatedAt":1,"parentSessionKey":"agent:main:trip"},{"key":"agent:main:subagent:rooms","label":"Rooms","updatedAt":1,"parentSessionKey":"agent:main:subagent:hotels"}]}"""
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture, screenshotSessionList = { sessions })
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("threads-collapse-all", model)
      model.enterScreenshotFixtureMode(AndroidScreenshotScene.Home)
      composeRule.setContent {
        if (mounted.value) SessionsScreen(model, showSidebarButton = false, onOpenSidebar = {}, onOpenChat = {})
      }

      composeRule.waitUntil(5_000) {
        composeRule.onAllNodesWithContentDescription("Collapse child sessions").fetchSemanticsNodes().isNotEmpty()
      }
      composeRule.onNodeWithText("Rooms").assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Collapse all threads").performClick()
      composeRule.onNodeWithText("Hotels").assertDoesNotExist()

      composeRule.onNodeWithContentDescription("Expand child sessions").performClick()
      composeRule.onNodeWithText("Hotels").assertIsDisplayed()
      composeRule.onNodeWithText("Rooms").assertDoesNotExist()

      composeRule.onNodeWithContentDescription("Collapse all threads").performClick()
      composeRule.onNodeWithContentDescription("Expand all threads").performClick()
      composeRule.onNodeWithText("Rooms").assertIsDisplayed()

      composeRule.onAllNodesWithContentDescription("Collapse child sessions").onFirst().performClick()
      composeRule.onNodeWithContentDescription("Expand all threads").performClick()
      composeRule.onNodeWithText("Rooms").assertIsDisplayed()
    } finally {
      composeRule.runOnIdle { mounted.value = false }
      models.clear()
      try {
        closeNodeRuntimeTestFixture(runtime)
      } finally {
        bindNodeRuntimeTestFixture(app, previousRuntime)
      }
    }
  }
}
