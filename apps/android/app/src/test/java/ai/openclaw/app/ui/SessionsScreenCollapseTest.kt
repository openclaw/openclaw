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
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import android.content.Context
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class SessionsScreenCollapseTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun collapsedThreadSurvivesLeavingThreadsAndStaysWithItsGateway() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previousRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("threads-collapse-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    try {
      val original = ReflectionHelpers.getField<suspend (String, String?) -> String>(runtime.chat, "requestGateway")
      val request: suspend (String, String?) -> String = { method, params ->
        if (method == "sessions.list") {
          """{"sessions":[{"key":"agent:main:trip","label":"Trip","updatedAt":2},{"key":"agent:main:subagent:hotels","label":"Hotels","updatedAt":1,"parentSessionKey":"agent:main:trip"}]}"""
        } else {
          original(method, params)
        }
      }
      val scopedRequest: suspend (String, String, String?) -> String = { _, method, params -> request(method, params) }
      ReflectionHelpers.setField(runtime.chat, "requestGateway", request)
      ReflectionHelpers.setField(runtime.chat, "requestGatewayForGateway", scopedRequest)
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("threads-collapse", model)
      model.enterScreenshotFixtureMode(AndroidScreenshotScene.Home)
      listOf("home", "work").forEach { id ->
        prefs.gatewayRegistry.upsert(GatewayRegistryEntry(id, GatewayRegistryEntryKind.MANUAL, id))
      }
      prefs.gatewayRegistry.setActive("home")
      composeRule.setContent { if (mounted.value) ShellScreen(viewModel = model) }

      fun open(page: String) {
        composeRule.onNode(hasText(page) and hasClickAction() and hasAnyAncestor(hasTestTag("sidebar-permanent"))).performClick()
        composeRule.waitForIdle()
      }

      open("Threads")
      composeRule.onNodeWithContentDescription("Collapse child sessions").performClick()
      composeRule.onNodeWithContentDescription("Expand child sessions").assertIsDisplayed()

      open("Overview")
      composeRule.onNodeWithContentDescription("Expand child sessions").assertDoesNotExist()
      open("Threads")
      composeRule.onNodeWithContentDescription("Expand child sessions").assertIsDisplayed()

      composeRule.runOnIdle { prefs.gatewayRegistry.setActive("work") }
      open("Threads")
      composeRule.onNodeWithContentDescription("Collapse child sessions").assertIsDisplayed()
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
