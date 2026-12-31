package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.HomeDestination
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
import android.graphics.Bitmap
import android.provider.Settings
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.util.UUID

/** Exercises the real shell -> Overview boundary with an isolated, in-memory runtime. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi", instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class OverviewLayoutTest {
  private val composeRule = createComposeRule()
  private val models = ViewModelStore()
  private lateinit var app: NodeApp
  private lateinit var prefs: SecurePrefs
  private lateinit var runtime: NodeRuntime
  private lateinit var model: MainViewModel
  private var previousRuntime: NodeRuntime? = null
  private var restoreAnimatorScale: (() -> Unit)? = null
  private val evidence by lazy {
    File("build/outputs/overview-layout", UUID.randomUUID().toString()).also { check(it.mkdirs()) }
  }

  @get:Rule
  val fixtureRules: RuleChain =
    RuleChain
      .outerRule(
        object : ExternalResource() {
          override fun after() {
            try {
              models.clear()
            } finally {
              try {
                if (::runtime.isInitialized) closeNodeRuntimeTestFixture(runtime)
              } finally {
                try {
                  if (::app.isInitialized) bindNodeRuntimeTestFixture(app, previousRuntime)
                } finally {
                  AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
                  restoreAnimatorScale?.invoke()
                }
              }
            }
          }
        },
      ).around(composeRule)

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    previousRuntime = app.peekRuntime()
    val resolver = app.contentResolver
    val originalScale = Settings.Global.getString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE)
    restoreAnimatorScale = { Settings.Global.putString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale) }
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    prefs = SecurePrefs(app, app.getSharedPreferences("overview-layout-" + UUID.randomUUID(), Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Home)
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("overview", model)
    model.enterScreenshotFixtureMode(AndroidScreenshotScene.Home)
  }

  @Test
  fun overviewOpensTheMainChatANewChatAndTalkSettings() {
    composeRule.setContent { ShellScreen(model) }
    composeRule.waitUntil { model.chatSessions.value.isNotEmpty() }
    capture("overview")
    composeRule.onNode(overview(AndroidScreenshotFixture.primarySessionTitle)).performScrollTo().assertIsDisplayed()

    composeRule.onNode(hasContentDescription("main chat", substring = true)).performScrollTo().performClick()
    composeRule.onNodeWithContentDescription("Chat actions").assertIsDisplayed()
    composeRule.runOnIdle { assertEquals(AndroidScreenshotFixture.mainSessionKey, model.chatSessionKey.value) }
    composeRule.runOnIdle { model.requestHomeDestination(HomeDestination.Connect) }

    composeRule.onNode(overview("Talk settings")).performScrollTo().performClick()
    composeRule.onNodeWithText("Configure wake words, talk, and playback.").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Back").performClick()

    composeRule.onNode(overview("New chat")).performClick()
    composeRule.onNodeWithContentDescription("Chat actions").assertIsDisplayed()
  }

  @Test
  fun losingTheConnectionKeepsTheLoadedSessionsBesideRetry() {
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(AndroidScreenshotFixture.gatewayId, GatewayRegistryEntryKind.MANUAL, "Studio"))
    prefs.gatewayRegistry.setActive(AndroidScreenshotFixture.gatewayId)
    composeRule.setContent { ShellScreen(model) }
    composeRule.waitUntil { model.chatSessions.value.isNotEmpty() }
    composeRule.runOnIdle { runtime.disconnect() }
    capture("offline")
    composeRule.onNodeWithText("Offline").assertIsDisplayed()
    composeRule.onNodeWithText("Retry").assertIsDisplayed().assertHasClickAction()
    composeRule.onNodeWithText("Saved sessions").assertIsDisplayed()
    composeRule.onNode(overview(AndroidScreenshotFixture.primarySessionTitle)).performScrollTo().assertIsDisplayed()
  }

  private fun overview(text: String) = hasText(text) and hasAnyAncestor(hasTestTag("sidebar-drawer")).not()

  private fun capture(name: String) {
    val image = composeRule.onRoot().captureToImage().asAndroidBitmap()
    assertTrue("Capture must include the full phone root", image.width >= 360 && image.height >= 700)
    File(evidence, "$name.png").outputStream().use { stream ->
      assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, stream))
    }
    println("OVERVIEW_LAYOUT_PROOF " + File(evidence, "$name.png").absolutePath)
  }
}
