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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w1000dp-h1000dp-mdpi")
class SkillsSwitchAccessibilityTest {
  @get:Rule
  val composeRule = createComposeRule()

  private val mounted = mutableStateOf(true)
  private val viewModels = ViewModelStore()
  private val alphaEnabled = AtomicBoolean(true)
  private val betaEnabled = AtomicBoolean(false)
  private val staleList = AtomicReference<String?>()
  private val updates = CopyOnWriteArrayList<Pair<String, Boolean>>()
  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private lateinit var viewModel: MainViewModel
  private lateinit var gateway: NodeRuntimeGatewayTestFixture
  private val methods = setOf("agents.list", "skills.status", "skills.update")
  private var originalRuntime: NodeRuntime? = null

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    originalRuntime = app.peekRuntime()
    val preferences = app.getSharedPreferences("skill-switches-${UUID.randomUUID()}", Context.MODE_PRIVATE)
    val prefs = SecurePrefs(app, preferences)
    runtime =
      NodeRuntime(
        app,
        prefs,
        NodeRuntimeMode.Live,
        initialForeground = false,
        initialReconnectSuppressed = true,
      )
    bindNodeRuntimeTestFixture(app, runtime)
    gateway = NodeRuntimeGatewayTestFixture(runtime)
    gateway.respond = { request ->
      when (request.method) {
        // Like the real Gateway, the first list after a change can still be the old one.
        "skills.status" -> {
          staleList.getAndSet(null) ?: skillList()
        }

        "skills.update" -> {
          val payload = request.params
          val key = payload.getValue("skillKey").jsonPrimitive.content
          val enabled = payload.getValue("enabled").jsonPrimitive.boolean
          staleList.set(skillList())
          when (key) {
            "alpha" -> alphaEnabled.set(enabled)
            "beta" -> betaEnabled.set(enabled)
            else -> error("Unexpected skill: $key")
          }
          updates.add(key to enabled)
          "{}"
        }

        else -> {
          null
        }
      }
    }
    runBlocking { gateway.connect(methods = methods) }
    viewModel = MainViewModel(app, prefs, SavedStateHandle())
    viewModels.put("skills", viewModel)
    viewModel.refreshSkills()
    composeRule.setContent {
      if (mounted.value) {
        ClawDesignTheme { SkillsSettingsScreen(viewModel = viewModel, onBack = {}) }
      }
    }
    awaitSkills(alpha = true, beta = false)
    awaitAdmin(true)
  }

  @After
  fun tearDown() {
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

  @Test
  fun switchLivesInTheDetailAndTheListKeepsItsFilterOnReturn() {
    gatewaySwitch().assertDoesNotExist()
    composeRule.onNodeWithText("Ready 1").performClick()
    composeRule.onNodeWithText("Beta skill").assertDoesNotExist()
    composeRule.onNodeWithText("Alpha skill").performScrollTo().performClick()

    gatewaySwitch().assertIsOn()
    gatewaySwitch().performClick()
    awaitSkills(alpha = false, beta = false)
    gatewaySwitch().assertIsOff()
    assertEquals(listOf("alpha" to false), updates.toList())

    composeRule.onNodeWithContentDescription("Back").performClick()
    composeRule.onNodeWithText("No skills in this filter").assertExists()
    composeRule.onNodeWithText("Show all").performClick()
    composeRule.onNodeWithText("Alpha skill").assertExists()
    composeRule.onNodeWithText("Beta skill").assertExists()
  }

  @Test
  fun detailSwitchKeepsItsTargetAndCheckedStateWhenManagementIsDisabled() {
    val row = composeRule.onNodeWithText("Beta skill")
    row.performScrollTo()
    row.performClick()
    composeRule.waitForIdle()
    val beta = gatewaySwitch()
    beta.assertExists()
    beta.performScrollTo()
    beta.assertIsOff()
    beta.assertIsEnabled()
    beta.performClick()
    composeRule.waitForIdle()
    awaitSkills(alpha = true, beta = true)
    beta.assertIsOn()
    assertEquals(listOf("beta" to true), updates.toList())

    runBlocking { gateway.connect(methods = methods, scopes = emptyList()) }
    viewModel.refreshSkills()
    awaitSkills(alpha = true, beta = true)
    awaitAdmin(false)
    composeRule.onNodeWithText("Only admins can change skills", substring = true).assertExists()
    beta.assertIsOn()
    beta.assertIsNotEnabled()
    assertEquals(listOf("beta" to true), updates.toList())

    runBlocking { gateway.connect(methods = methods, scopes = listOf("operator.admin")) }
    viewModel.refreshSkills()
    awaitSkills(alpha = true, beta = true)
    awaitAdmin(true)
    composeRule.onNodeWithText("Only admins can change skills", substring = true).assertDoesNotExist()
    beta.assertIsEnabled()
    beta.performClick()
    composeRule.waitForIdle()
    awaitSkills(alpha = true, beta = false)
    beta.assertIsOff()
    assertEquals(listOf("beta" to true, "beta" to false), updates.toList())
  }

  private fun skillList() =
    """
    {"skills":[
      {"skillKey":"alpha","name":"Alpha skill","source":"openclaw-managed",
       "disabled":${!alphaEnabled.get()},"eligible":true},
      {"skillKey":"beta","name":"Beta skill","source":"openclaw-managed",
       "disabled":${!betaEnabled.get()},"eligible":true}
    ]}
    """.trimIndent()

  private fun gatewaySwitch() =
    composeRule.onNode(
      hasText("Enable on", substring = true) and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch),
    )

  private fun awaitSkills(
    alpha: Boolean,
    beta: Boolean,
  ) {
    composeRule.waitUntil(timeoutMillis = 5_000) {
      shadowOf(Looper.getMainLooper()).idle()
      val state = runtime.skillsState.value
      val skills = state.summary.orEmpty()
      val actual = skills.associate { it.skillKey to !it.disabled }
      !state.refreshing && runtime.skillMutationKeys.value.isEmpty() &&
        actual == mapOf("alpha" to alpha, "beta" to beta)
    }
    composeRule.waitForIdle()
  }

  private fun awaitAdmin(expected: Boolean) {
    composeRule.waitUntil(timeoutMillis = 5_000) {
      shadowOf(Looper.getMainLooper()).idle()
      viewModel.operatorAdminScopeAvailable.value == expected
    }
    composeRule.waitForIdle()
  }
}
