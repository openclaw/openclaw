package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.ui.WorkspaceFilesScreen
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h891dp")
class WorkspaceFilesScreenTest {
  @get:Rule val compose = createComposeRule()

  private val app get() = RuntimeEnvironment.getApplication() as NodeApp
  private lateinit var server: GatewayWireTestServer
  private val requests = CopyOnWriteArrayList<JsonObject>()
  private val finalPage = AtomicReference<GatewayWireRequest>()
  private val models = ViewModelStore()
  private lateinit var runtime: NodeRuntime
  private var showScreen by mutableStateOf(true)
  private var animationScale = 1f
  private var contentInstalled = false

  @Before
  fun setUp() {
    animationScale = Settings.Global.getFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    server = GatewayWireTestServer(prepareResponse = ::response)
    val endpoint = server.endpoint
    val prefs = SecurePrefs(app, app.getSharedPreferences("workspace-files-screen-test", Context.MODE_PRIVATE))
    prefs.setManualTls(false)
    prefs.saveGatewayCredentials(endpoint.stableId, token = "synthetic-files-proof")
    runtime = NodeRuntime(app, prefs)
    bindNodeRuntimeTestFixture(app, runtime)
    val model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("files", model)
    model.setForeground(true)
    compose.setContent {
      ClawDesignTheme(dark = false) {
        if (showScreen) WorkspaceFilesScreen(model, onBack = {})
      }
    }
    contentInstalled = true
    compose.runOnIdle { model.connect(endpoint) }
    compose.waitUntil(15_000) {
      compose.onAllNodesWithText("file-000.txt").fetchSemanticsNodes().isNotEmpty()
    }
    assertEquals(1, requests.size)
    awaitReady()
    compose.onNodeWithText("file-000.txt").assertIsDisplayed()
  }

  @After
  fun tearDown() {
    try {
      try {
        if (contentInstalled) {
          compose.runOnIdle { showScreen = false }
          compose.waitForIdle()
        }
      } finally {
        models.clear()
        if (::runtime.isInitialized) closeNodeRuntimeTestFixture(runtime)
      }
    } finally {
      bindNodeRuntimeTestFixture(app, null)
      try {
        if (::server.isInitialized) runBlocking { server.close() }
      } finally {
        Settings.Global.putFloat(app.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, animationScale)
      }
    }
  }

  @Test
  fun successfulFinalPageClearsAppendErrorAndRepeatedFailuresKeepRows() {
    // The default RPC page is 250 rows. Both failed retries must keep that offset and those rows.
    loadMore()
    compose.waitUntil(15_000) { requests.size == 2 }
    assertFailedPage()
    loadMore()
    compose.waitUntil(15_000) { requests.size == 3 }
    assertFailedPage()

    loadMore()
    compose.waitUntil(15_000) { finalPage.get() != null }
    // A pending retry is not recovery: retain the old error until the request succeeds.
    compose.onNode(hasScrollAction()).performScrollToIndex(0)
    compose.onNodeWithText("Files unavailable").assertIsDisplayed()
    compose.onNodeWithText("file-000.txt").assertIsDisplayed()
    checkNotNull(finalPage.getAndSet(null)).reply(listing(offset = 250, count = 1))
    awaitReady()
    compose.onNode(hasScrollAction()).performScrollToNode(hasText("file-250.txt"))
    compose.onNodeWithText("file-250.txt").assertIsDisplayed()
    compose.onNodeWithText("Load more").assertDoesNotExist()
    compose.onNode(hasScrollAction()).performScrollToIndex(0)
    compose.onNodeWithText("file-000.txt").assertIsDisplayed()
    compose.onNodeWithText("Files unavailable").assertDoesNotExist()
    compose.onNodeWithText("Could not load this folder.").assertDoesNotExist()
    assertEquals(listOf(null, "250", "250", "250"), requests.map { it["offset"]?.jsonPrimitive?.content })
    // Exercise the server's default page size instead of reducing it for this fixture.
    requests.forEach { assertEquals(null, it["limit"]) }
  }

  private fun loadMore() {
    compose.onNode(hasScrollAction()).performScrollToNode(hasText("Load more"))
    compose.onNodeWithText("Load more").performClick()
  }

  private fun awaitReady() {
    compose.waitUntil(15_000) {
      compose.onAllNodesWithContentDescription("Refresh").fetchSemanticsNodes().isNotEmpty()
    }
  }

  private fun assertFailedPage() {
    compose.onNode(hasScrollAction()).performScrollToIndex(0)
    awaitReady()
    compose.onNodeWithText("Files unavailable").assertIsDisplayed()
    compose.onNodeWithText("Could not load this folder.").assertIsDisplayed()
    compose.onNodeWithText("file-000.txt").assertIsDisplayed()
    compose.onNode(hasScrollAction()).performScrollToNode(hasText("250 of 251"))
    compose.onNodeWithText("Load more").assertIsDisplayed()
  }

  private fun response(request: GatewayWireRequest): suspend () -> Unit {
    val payload =
      when (request.method) {
        "connect" -> {
          val role =
            request.params
              .getValue("role")
              .jsonPrimitive.content
          """{"type":"hello-ok","protocol":3,"server":{"host":"files-proof","version":"proof"},"features":{"methods":["agents.list","agents.workspace.list"],"events":[]},"auth":{"role":"$role","scopes":["operator.read"]},"snapshot":{"sessionDefaults":{"mainSessionKey":"agent:main:main"}}}"""
        }

        "agents.list" -> {
          """{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}"""
        }

        "agents.workspace.list" -> {
          requests += request.params
          when (requests.size) {
            1 -> {
              listing(offset = 0, count = 250)
            }

            2, 3 -> {
              return { request.reject(ErrorShape("UNAVAILABLE", "synthetic page failure")) }
            }

            else -> {
              finalPage.set(request)
              return {}
            }
          }
        }

        else -> {
          "{}"
        }
      }
    return { request.reply(payload) }
  }

  private fun listing(
    offset: Int,
    count: Int,
  ): String =
    buildJsonObject {
      put("path", "")
      put("offset", offset)
      put("totalEntries", 251)
      put(
        "entries",
        JsonArray(
          (offset until offset + count).map { index ->
            val name = "file-" + index.toString().padStart(3, '0') + ".txt"
            buildJsonObject {
              put("path", name)
              put("name", name)
              put("kind", "file")
              put("size", 1)
            }
          },
        ),
      )
    }.toString()
}
