package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gateway.BrowserProfileAccess
import ai.openclaw.app.gateway.BrowserSessionLifecycleTest
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.admitBrowserOperator
import ai.openclaw.app.gateway.browserTestPrefs
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.gatewayRegistryEntry
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class SessionsScreenCollapseTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun collapsedThreadSurvivesNavigationAndRestorationOnlyForTheSameGatewayAndAccount() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val previousRuntime = app.peekRuntime()
    val prefs = app.browserTestPrefs()
    val endpoint = GatewayEndpoint.manual("gateway.example.test", 443, tlsEnabled = true)
    val target = gatewayProxyDestination(endpoint)
    val owner = app.browserSessions
    val platform = ReflectionHelpers.getField<BrowserProfileAccess>(owner, "profiles")

    fun signIn() {
      val login = owner.begin(target, endpoint)
      runBlocking { owner.admitBrowserOperator(login, endpoint) }
      owner.cancel(login)
    }

    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    val sessions =
      """{"sessions":[{"key":"agent:main:trip","label":"Trip","updatedAt":2},{"key":"agent:main:subagent:hotels","label":"Hotels","updatedAt":1,"parentSessionKey":"agent:main:trip"}]}"""
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture, browserSessions = owner, screenshotSessionList = { sessions })
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("threads-collapse", model)
      model.enterScreenshotFixtureMode(AndroidScreenshotScene.Home)
      val work = GatewayEndpoint.manual(endpoint.host, endpoint.port, tlsEnabled = true, contextPath = "/work")
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
      prefs.gatewayRegistry.upsert(gatewayRegistryEntry(work, null))
      prefs.gatewayRegistry.setActive(endpoint.stableId)
      composeRule.runOnUiThread {
        ReflectionHelpers.setField(owner, "profiles", BrowserSessionLifecycleTest.Profiles())
        signIn()
      }
      val restoration = StateRestorationTester(composeRule)
      restoration.setContent { if (mounted.value) ShellScreen(viewModel = model) }

      fun open(page: String) {
        composeRule.onNode(hasText(page) and hasClickAction() and hasAnyAncestor(hasTestTag("sidebar-permanent"))).performClick()
        composeRule.waitForIdle()
      }

      open("Threads")
      composeRule.waitUntil(5_000) {
        composeRule.onAllNodesWithContentDescription("Collapse child sessions").fetchSemanticsNodes().isNotEmpty()
      }
      val child = composeRule.onNode(hasText("Hotels") and !hasAnyAncestor(hasTestTag("sidebar-permanent")))

      fun collapse() {
        child.assertIsDisplayed()
        composeRule.onNodeWithContentDescription("Collapse child sessions").performClick()
        composeRule.onNodeWithContentDescription("Expand child sessions").assertIsDisplayed()
        child.assertDoesNotExist()
      }

      collapse()

      open("Overview")
      composeRule.onNodeWithContentDescription("Expand child sessions").assertDoesNotExist()
      open("Threads")
      composeRule.onNodeWithContentDescription("Expand child sessions").assertIsDisplayed()

      restoration.emulateSavedInstanceStateRestore()
      composeRule.onNodeWithContentDescription("Expand child sessions").assertIsDisplayed()
      child.assertDoesNotExist()

      open("Overview")
      drainWithMainLooper { model.signOutBrowserSession(target) }
      composeRule.runOnIdle { signIn() }
      open("Threads")
      collapse()
      composeRule.runOnIdle { signIn() }
      collapse()
      open("Overview")
      assertTrue(prefs.usesBrowserIdentity(endpoint.stableId))
      drainWithMainLooper { model.saveGatewayProxyCredentials(endpoint, null) }
      assertFalse(prefs.usesBrowserIdentity(endpoint.stableId))
      assertTrue(model.usesBrowserLogin(work.stableId, owner.signedInOrigins.value.single()))
      open("Threads")
      collapse()
      composeRule.runOnIdle { prefs.gatewayRegistry.setActive(work.stableId) }
      open("Threads")
      composeRule.onNodeWithContentDescription("Collapse child sessions").assertIsDisplayed()
      child.assertIsDisplayed()
    } finally {
      composeRule.runOnIdle { mounted.value = false }
      models.clear()
      try {
        closeNodeRuntimeTestFixture(runtime)
      } finally {
        try {
          composeRule.runOnIdle { owner.signOut(target) }
        } finally {
          ReflectionHelpers.setField(owner, "profiles", platform)
          bindNodeRuntimeTestFixture(app, previousRuntime)
        }
      }
    }
  }
}
