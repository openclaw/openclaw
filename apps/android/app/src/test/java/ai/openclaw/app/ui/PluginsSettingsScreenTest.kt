package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.os.Looper
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w400dp-h1200dp-mdpi")
class PluginsSettingsScreenTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun disablingNamesWhatIsLostAndWritesOnlyAfterConfirmation() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val originalRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("plugins-screen-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.Live, initialForeground = false, initialReconnectSuppressed = true)
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val viewModels = ViewModelStore()
    val mounted = mutableStateOf(true)
    val enabled = AtomicBoolean(true)
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      gateway.respond = { request ->
        when (request.method) {
          "plugins.list" -> {
            """{"mutationAllowed":true,"plugins":[{"id":"diffs","name":"Diffs","catalogId":"local_diffs","origin":"bundled","installed":true,"enabled":${enabled.get()},"state":"${if (enabled.get()) "enabled" else "disabled"}"},{"id":"slack","name":"Slack","origin":"bundled","installed":true,"enabled":true,"state":"needs-setup","channelIds":["slack"]}]}"""
          }

          "plugins.catalog.get" -> {
            """{"plugin":{"id":"local_diffs","catalog":{},"local":{"pluginId":"diffs"}},"detail":{"contracts":{"webSearchProviders":["diffs"]}}}"""
          }

          "plugins.setEnabled" -> {
            enabled.set(false)
            """{"ok":true,"restartRequired":false}"""
          }

          else -> {
            null
          }
        }
      }
      runBlocking { gateway.connect() }
      val viewModel = MainViewModel(app, prefs, SavedStateHandle()).also { viewModels.put("plugins", it) }
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { PluginsSettingsScreen(viewModel = viewModel, onBack = {}) }
        }
      }

      await("Built-in · Enabled")
      composeRule.onNode(hasSetTextAction()).performTextInput("needs setup")
      composeRule.onNodeWithText("Diffs").assertDoesNotExist()
      composeRule.onNodeWithText("Slack").performClick()
      composeRule.onNodeWithText("Connect a Slack account on the computer running", substring = true).assertExists()
      composeRule.onNodeWithText("Enable on", substring = true).assertDoesNotExist()
      composeRule.onNodeWithContentDescription("Back").performClick()
      composeRule.onNodeWithContentDescription("Clear").performClick()

      composeRule.onNodeWithText("Diffs").performClick()
      await("Web search")
      composeRule.onNodeWithText("Enable on", substring = true).assertIsOn().performClick()
      composeRule.onNodeWithText("will lose access to web search.", substring = true).assertExists()
      composeRule.onNodeWithText("Cancel").performClick()
      assertEquals(0, gateway.requests.count { it.method == "plugins.setEnabled" })

      composeRule.onNodeWithText("Enable on", substring = true).performClick()
      composeRule.onNodeWithText("Disable").performClick()
      composeRule.waitUntil(5_000) {
        shadowOf(Looper.getMainLooper()).idle()
        runtime.pluginsState.value.inventory
          ?.plugins
          ?.first()
          ?.enabled == false
      }
      composeRule.onNodeWithText("Enable on", substring = true).assertIsOff()
      assertEquals(1, gateway.requests.count { it.method == "plugins.setEnabled" })
    } finally {
      try {
        composeRule.runOnIdle { mounted.value = false }
        viewModels.clear()
      } finally {
        try {
          runBlocking { gateway.close() }
        } finally {
          bindNodeRuntimeTestFixture(app, originalRuntime)
        }
      }
    }
  }

  private fun await(text: String) {
    val deadline = System.nanoTime() + 5_000_000_000
    while (composeRule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isEmpty()) {
      check(System.nanoTime() < deadline) { "\"$text\" never appeared" }
      shadowOf(Looper.getMainLooper()).idle()
      composeRule.waitForIdle()
      Thread.sleep(10)
    }
  }
}
