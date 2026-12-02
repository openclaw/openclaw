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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class SkillsGatewayScopeTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun detailSurvivesSameGatewayRefreshButNotGatewaySwitch() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val originalRuntime = app.peekRuntime()
    val preferences =
      app.getSharedPreferences("skills-gateway-scope-${UUID.randomUUID()}", Context.MODE_PRIVATE)
    val prefs = SecurePrefs(app, preferences)
    val runtime =
      NodeRuntime(
        app,
        prefs,
        NodeRuntimeMode.Live,
        initialForeground = false,
        initialReconnectSuppressed = true,
      )
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val gatewayA = gateway.endpoint
    val gatewayB = gateway.addGateway()
    val viewModels = ViewModelStore()
    val mounted = mutableStateOf(true)
    val gatewayAName = AtomicReference("Gateway A skill")
    val detailSubtitle = "Inspect and manage installed skill state."

    fun awaitSkills(name: String) {
      composeRule.waitUntil(timeoutMillis = 5_000) {
        val state = runtime.skillsState.value
        val skill = state.summary?.singleOrNull()
        !state.refreshing && skill?.name == name
      }
      composeRule.waitForIdle()
    }

    try {
      bindNodeRuntimeTestFixture(app, runtime)
      gateway.respond = respond@{ request ->
        if (request.method != "skills.status") return@respond null
        val name =
          when (request.gatewayId) {
            gatewayA.stableId -> gatewayAName.get()
            gatewayB.stableId -> "Gateway B skill"
            else -> error("Unexpected gateway: ${request.gatewayId}")
          }
        """
        {"skills":[{"skillKey":"shared-skill","name":"$name",
        "source":"openclaw-managed","disabled":false,"eligible":true}]}
        """.trimIndent()
      }
      runBlocking { gateway.connect(methods = setOf("agents.list", "skills.status")) }
      val viewModel = MainViewModel(app, prefs, SavedStateHandle())
      viewModels.put("skills", viewModel)
      viewModel.refreshSkills()
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { SkillsSettingsScreen(viewModel = viewModel, onBack = {}) }
        }
      }
      awaitSkills("Gateway A skill")
      composeRule.onNodeWithText("Gateway A skill").performScrollTo().performClick()
      composeRule.waitForIdle()
      composeRule.onNodeWithText(detailSubtitle).assertIsDisplayed()

      // A refreshed summary is not a new owner: keep the user's open detail.
      gatewayAName.set("Gateway A refreshed")
      viewModel.refreshSkills()
      awaitSkills("Gateway A refreshed")
      composeRule.onNodeWithText(detailSubtitle).assertIsDisplayed()
      composeRule.onAllNodesWithText("Gateway A refreshed").onFirst().assertIsDisplayed()

      // A real connection to B replaces the active summary and detail owner.
      runBlocking { gateway.connect(methods = setOf("agents.list", "skills.status"), endpoint = gatewayB) }
      viewModel.refreshSkills()
      awaitSkills("Gateway B skill")
      composeRule.onNodeWithText(detailSubtitle).assertDoesNotExist()
      composeRule.onNodeWithText("Search installed skills").assertIsDisplayed()

      // The same skill key on B is still usable, but requires an explicit new selection.
      composeRule.onNodeWithText("Gateway B skill").performScrollTo().performClick()
      composeRule.waitForIdle()
      composeRule.onNodeWithText(detailSubtitle).assertIsDisplayed()
      composeRule.onAllNodesWithText("Gateway B skill").onFirst().assertIsDisplayed()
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
}
