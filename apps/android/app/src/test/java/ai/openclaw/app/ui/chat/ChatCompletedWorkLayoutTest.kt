package ai.openclaw.app.ui.chat

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.AndroidScreenshotScene
import ai.openclaw.app.GatewayExecApprovalInboxState
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.chat.AndroidClientDatabases
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.content.Context
import android.graphics.Bitmap
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.IdlingResource
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ErrorCollector
import org.junit.rules.ExternalResource
import org.junit.rules.RuleChain
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(
  sdk = [34],
  qualifiers = "en-rUS-w360dp-h800dp-420dpi",
  instrumentedPackages = ["ai.openclaw.app.AndroidScreenshotFixture"],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatCompletedWorkLayoutTest {
  private val composeRule = createComposeRule()
  private val assertions = ErrorCollector()
  private val models = ViewModelStore()
  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private lateinit var model: MainViewModel
  private lateinit var controller: ChatController
  private var previousRuntime: NodeRuntime? = null
  private var restoreAnimatorScale: (() -> Unit)? = null
  private val chatVisible = mutableStateOf(true)

  @Volatile private var historyResponse: String? = HISTORY

  // Dispose Compose consumers before joining runtime cleanup, even on the negative baseline.
  @get:Rule
  val fixtureRules: RuleChain =
    RuleChain
      .outerRule(assertions)
      .around(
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
    restoreAnimatorScale = {
      Settings.Global.putString(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, originalScale)
    }
    Settings.Global.putFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
    val prefs = SecurePrefs(app, app.getSharedPreferences("completed-work-" + UUID.randomUUID(), Context.MODE_PRIVATE))
    AndroidScreenshotFixture.configure(AndroidScreenshotScene.Chat)
    runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    bindNodeRuntimeTestFixture(app, runtime)
    drainWithMainLooper {
      ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases").clientStateDatabase()
    }
    controller = ReflectionHelpers.getField(runtime, "chat")
    ReflectionHelpers.setField(controller, "transcriptCache", ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases").transcriptCache())
    val requestField = ChatController::class.java.getDeclaredField("requestGatewayForGateway").apply { isAccessible = true }

    @Suppress("UNCHECKED_CAST")
    val originalRequest = requestField.get(controller) as suspend (String, String, String?) -> String
    val request: suspend (String, String, String?) -> String = { gatewayId, method, params ->
      when {
        method == "chat.history" &&
          Json
            .parseToJsonElement(checkNotNull(params))
            .jsonObject["sessionKey"]
            ?.jsonPrimitive
            ?.content == SESSION -> checkNotNull(historyResponse) { "History offline" }

        method == "chat.history" &&
          Json
            .parseToJsonElement(checkNotNull(params))
            .jsonObject["sessionKey"]
            ?.jsonPrimitive
            ?.content == OTHER_SESSION -> OTHER_HISTORY

        method == "question.list" -> """{"questions":[]}"""

        else -> originalRequest(gatewayId, method, params)
      }
    }
    requestField.set(controller, request)
    model = MainViewModel(app, prefs, SavedStateHandle())
    models.put("chat", model)
    model.enterScreenshotFixtureMode(AndroidScreenshotScene.Chat)
    // Select through the real owner rather than changing the shared screenshot session constant.
    model.switchChatSession(SESSION, "main")
    composeRule.setContent {
      ClawDesignTheme {
        Box(Modifier.size(width = 360.dp, height = 800.dp).background(ClawTheme.colors.canvas).clipToBounds()) {
          if (chatVisible.value) {
            ChatScreen(
              viewModel = model,
              talkActive = false,
              showSidebarButton = true,
              onOpenSidebar = {},
              onToggleTalk = {},
              onOpenDashboard = {},
              onOpenGatewaySettings = {},
            )
          }
        }
      }
    }
    composeRule.waitUntil {
      // IO publications reach the ViewModel bridges through Android Main.
      composeRule.runOnIdle {
        model.chatSessionKey.value == SESSION && !model.chatHistoryLoading.value &&
          model.chatHealthOk.value && model.chatMessages.value.size == 5 && runtime.chat.pendingRunCount.value == 0
      }
    }
  }

  @Test
  @Config(sdk = [31])
  fun browserDismissalSurvivesRefreshAndSessionSwitchUntilReopenedOrNewToolPresentation() {
    fun browserResult(id: String) =
      JsonObject(
        toolResult(id, "browser", "Browser ready", false) +
          (
            "details" to
              buildJsonObject {
                put(
                  "browserTab",
                  buildJsonObject {
                    put("target", "host")
                    put("profile", "openclaw")
                    put("targetId", "travel")
                    put("url", "https://example.test/travel")
                  },
                )
              }
          ),
      )

    showToolResults(emptyList())
    composeRule.runOnIdle { controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"browser","toolCallId":"raw-browser"}}""") }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatPendingToolCalls.value.any { it.toolCallId == "raw-browser" } } }
    composeRule.runOnIdle {
      val pending = model.chatPendingToolCalls.value.single()
      assertEquals("browser", pending.name)
      assertEquals(null, pending.activity)
      assertEquals(null, pending.args)
    }
    capture("raw-browser-active")
    assertions.checkSucceeds { composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).assertIsDisplayed().assert(hasText("Browser", substring = true).not()) }
    composeRule.runOnIdle { controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"result","name":"browser","toolCallId":"raw-browser"}}""") }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatPendingToolCalls.value.none { it.toolCallId == "raw-browser" } } }
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"browser","toolCallId":"raw-hidden-browser"}}""")
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:raw-hidden-browser","toolCallId":"raw-hidden-browser","name":"browser","kind":"tool","phase":"start","title":"Browser","status":"running","commandBearing":false,"hideFromChannelProgress":true}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "raw-hidden-browser" && it.activity?.hideFromChannelProgress == true } } }
    capture("raw-browser-prepared-hidden")
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    for (session in listOf(OTHER_SESSION, SESSION)) {
      composeRule.runOnIdle { model.switchChatSession(session, "main") }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty() } }
    }
    val original = browserResult("browser-first")
    showToolResults(listOf(original))
    composeRule.onNodeWithText("Agent browser").assertIsDisplayed()
    capture("browser-unavailable")
    composeRule.onNodeWithText("Browser view unavailable. Update your Gateway and use its bundled web app.").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Control browser").assertIsNotEnabled()
    val reader = composeRule.onNode(hasScrollToIndexAction())
    val boundsWithBrowser = reader.getUnclippedBoundsInRoot()
    composeRule.onNodeWithContentDescription("Close").performTouchInput { click() }
    composeRule.onNodeWithText("Agent browser").assertDoesNotExist()
    val boundsWithoutBrowser = reader.getUnclippedBoundsInRoot()
    assertTrue(boundsWithoutBrowser.bottom - boundsWithoutBrowser.top > boundsWithBrowser.bottom - boundsWithBrowser.top)
    composeRule.runOnIdle { chatVisible.value = false }
    composeRule.runOnIdle { chatVisible.value = true }
    composeRule.onNodeWithText("Agent browser").assertDoesNotExist()

    showToolResults(listOf(JsonObject(original + ("content" to JsonPrimitive("Refreshed browser result")))))
    composeRule.waitUntil {
      composeRule.runOnIdle {
        model.chatMessages.value
          .singleOrNull()
          ?.content
          ?.singleOrNull()
          ?.toolActivity
          ?.result == "Refreshed browser result"
      }
    }
    composeRule.onNodeWithText("Agent browser").assertDoesNotExist()
    for (session in listOf(OTHER_SESSION, SESSION)) {
      composeRule.runOnIdle { model.switchChatSession(session, "main") }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatSessionKey.value == session && !model.chatHistoryLoading.value &&
            model.chatMessages.value
              .lastOrNull()
              ?.entryId == if (session == SESSION) "browser-first" else "work-final"
        }
      }
      composeRule.onNodeWithText("Agent browser").assertDoesNotExist()
    }

    composeRule.onNodeWithContentDescription("Chat actions").performTouchInput { click() }
    composeRule.onNodeWithText("Agent browser").performTouchInput { click() }
    composeRule.onNodeWithText("Agent browser").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Close").performTouchInput { click() }
    showToolResults(listOf(browserResult("browser-next")))
    composeRule.onNodeWithText("Agent browser").assertIsDisplayed()

    composeRule.runOnIdle { runtime.disconnect() }
    composeRule.waitUntil { composeRule.runOnIdle { !model.gatewayConnectionDisplay.value.isConnected } }
    composeRule.onNodeWithText("Agent browser").assertDoesNotExist()
  }

  @Test
  fun liveCommandKeepsPermanentApprovalBehindDetailsInTheRequestingChat() {
    val inbox = ReflectionHelpers.getField<MutableStateFlow<GatewayExecApprovalInboxState>>(runtime, "mutableExecApprovalInbox")
    for (name in listOf("exec", "tool_call", "shell_command")) {
      if (name != "exec") {
        composeRule.runOnIdle { inbox.value = GatewayExecApprovalInboxState(emptyList()) }
        for (session in listOf(OTHER_SESSION, SESSION)) {
          composeRule.runOnIdle { model.switchChatSession(session, "main") }
          composeRule.waitUntil { composeRule.runOnIdle { model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty() } }
        }
      }
      showToolResults(emptyList())
      val arguments = if (name == "tool_call") """{"id":"exec","args":{"command":"uptime"}}""" else """{"command":"uptime"}"""
      val approval =
        GatewayExecApprovalSummary(
          id = "approval",
          sessionKey = SESSION,
          commandText = verbatimText("uptime"),
          allowedDecisions = listOf("allow-once", "allow-always", "deny"),
          createdAtMs = System.currentTimeMillis(),
          expiresAtMs = System.currentTimeMillis() + 60_000,
        )
      composeRule.runOnIdle {
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"$name","toolCallId":"cmd","args":$arguments}}""")
        val activity = if (name == "shell_command") """{"itemId":"tool:cmd","toolCallId":"cmd","name":"shell_command","kind":"tool","phase":"start","title":"Shell Command","status":"running","meta":"uptime","commandBearing":true}""" else """{"itemId":"tool:cmd","toolCallId":"cmd","name":"exec","kind":"tool","phase":"start","title":"Exec","status":"running","meta":"uptime","commandBearing":true}"""
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":$activity}""")
        inbox.value = GatewayExecApprovalInboxState(listOf(approval))
      }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatPendingToolCalls.value.size == 1 && model.execApprovalInbox.value == inbox.value } }
      composeRule.runOnIdle {
        val pending = model.chatPendingToolCalls.value.single()
        assertEquals(name, pending.name)
        assertEquals(Json.parseToJsonElement(arguments).jsonObject, pending.args)
        assertEquals(if (name == "shell_command") "shell_command" else "exec", pending.activity?.name)
        assertEquals("running", pending.activity?.status)
      }
      capture("approval-$name-paused")
      assertions.checkSucceeds { composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assert(hasText("Commands")) }
      val once = composeRule.onNodeWithText(nativeString("Allow once"))
      val always = composeRule.onNodeWithText(nativeString("Always allow"))
      once.assertIsDisplayed()
      composeRule.onNodeWithContentDescription("Expires in ", substring = true).assertIsDisplayed()
      composeRule.onNodeWithText(nativeString("Deny")).assertIsDisplayed()
      always.assertDoesNotExist()
      assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("OpenClaw is working"), useUnmergedTree = true).assertDoesNotExist() }
      composeRule.onNode(hasText("uptime") and hasClickAction()).performClick()
      always.assertIsDisplayed()
      composeRule.onNodeWithText("Expires in ", substring = true).assertIsDisplayed()

      composeRule.runOnIdle { inbox.value = GatewayExecApprovalInboxState(listOf(approval.copy(allowedDecisions = listOf("allow-once", "deny")))) }
      composeRule.waitUntil { composeRule.runOnIdle { model.execApprovalInbox.value == inbox.value } }
      always.assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("Command approval")).assertIsDisplayed()

      composeRule.runOnIdle { inbox.value = GatewayExecApprovalInboxState(listOf(approval.copy(id = "other", sessionKey = OTHER_SESSION))) }
      composeRule.waitUntil { composeRule.runOnIdle { model.execApprovalInbox.value == inbox.value } }
      once.assertDoesNotExist()
      composeRule.onNodeWithText(nativeString("OpenClaw is working"), useUnmergedTree = true).assertIsDisplayed()
      composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assert(hasText("Running commands"))
    }
  }

  @Test
  fun liveToolActivityStartsCollapsed() {
    showToolResults(emptyList())
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"read","toolCallId":"live-read","args":{"path":"README.md"}}}""",
      )
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"live-exec","args":{"command":"pnpm test"}}}""",
      )
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.size == 2 } }
    capture("live-tools-collapsed")
    composeRule.onNode(hasText("File reads, Commands") and hasClickAction()).assertIsDisplayed()
    composeRule
      .onNode(hasText(nativeString("Tool activity")) and hasClickAction())
      .assertIsDisplayed()
      .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText("pnpm test", useUnmergedTree = true).assertDoesNotExist()
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:live-exec","kind":"tool","phase":"start","title":"Run tests","toolCallId":"live-exec","name":"exec","status":"running"}}""",
      )
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "live-exec" && it.activity?.status == "running" } } }
    val group = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    group.assert(hasText("File reads, Running commands"))
    group.performClick()
    val command = composeRule.onNode(hasText("pnpm test") and hasClickAction())
    command.performClick()
    capture("live-tools-expanded")
    showToolResults(listOf(toolResult("settled-live-exec", "exec", "All tests passed", false, toolCallId = "live-exec")))
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"read","toolCallId":"live-read","args":{"path":"README.md"}}}""",
      )
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"live-exec","args":{"command":"pnpm test"}}}""",
      )
      controller.handleGatewayEvent(
        "agent",
        """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:live-exec","kind":"tool","phase":"update","title":"Run tests","toolCallId":"live-exec","name":"exec","status":"running"}}""",
      )
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "live-exec" && it.activity?.status == "running" } } }
    capture("settled-before-terminal-activity")
    group.assert(hasText("File reads, Commands"))
    group.assert(hasText("Running commands").not())
    command.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    composeRule.onNodeWithText("All tests passed").assertIsDisplayed()
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"result","name":"exec","toolCallId":"live-exec"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatPendingToolCalls.value.size == 1 } }
    group.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    command.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    capture("completed-before-history")
    showToolResults(listOf(toolResult("live-read", "read", "Project ready", false), toolResult("live-exec", "exec", "All tests passed", false)))
    group.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    command.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    composeRule.onNodeWithText("All tests passed").assertIsDisplayed()
    capture("durable-tool-output")
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:live-read","kind":"tool","phase":"end","title":"Read project","toolCallId":"live-read","name":"read","status":"blocked"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.activity?.status == "blocked" } } }
    group.performClick()
    group.assert(hasText(nativeString("Blocked")))
    group.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    capture("blocked-tools-collapsed")
    for ((index, rawName) in listOf("mcp__openclaw__dispatch_action", "mcp_openclaw_tool_call").withIndex()) {
      for (session in listOf(OTHER_SESSION, SESSION)) {
        composeRule.runOnIdle { model.switchChatSession(session, "main") }
        composeRule.waitUntil {
          composeRule.runOnIdle { model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty() }
        }
      }
      val clear = index == 1
      val id = "wrapped-live-progress-$index"
      val inner = if (clear) """{"markdown":"","plan":[]}""" else """{"markdown":"Reading project files.","plan":[{"step":"Check files","status":"in_progress"}]}"""
      val outer = Json.parseToJsonElement("""{"id":"progress_card","args":$inner}""").jsonObject
      val output = if (clear) "Progress card cleared" else "Progress card updated (rev 9, 0/1 done)"
      showToolResults(
        listOf(toolResult(id, rawName, output, false)),
        activity = Json.parseToJsonElement("""[{"messageId":"$id","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed"}]}]""").jsonArray,
      )
      val receipt = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
      receipt.assertIsDisplayed()
      composeRule.runOnIdle {
        val tool =
          checkNotNull(
            model.chatMessages.value
              .single()
              .content
              .single()
              .toolActivity,
          )
        assertEquals(id, tool.toolCallId)
        assertEquals(rawName, tool.name)
        assertEquals(null, tool.arguments)
        assertEquals(output, tool.result)
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"$rawName","toolCallId":"$id","args":$outer}}""")
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed"}}""")
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"result","name":"$rawName","toolCallId":"$id","isError":false}}""")
      }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatToolActivities.value
            .singleOrNull()
            ?.let { it.toolCallId == id && it.isComplete && it.activity?.name == "progress_card" } == true
        }
      }
      composeRule.runOnIdle {
        val live = model.chatToolActivities.value.single()
        assertEquals(rawName, live.name)
        assertEquals(outer, live.args)
        assertEquals("completed", live.activity?.status)
        assertTrue(model.chatPendingToolCalls.value.isEmpty())
        val retained =
          checkNotNull(
            model.chatMessages.value
              .single()
              .content
              .single()
              .toolActivity,
          )
        assertEquals(live.toolCallId, retained.toolCallId)
        assertEquals(null, retained.arguments)
        assertEquals(output, retained.result)
      }
      capture("live-wrapped-progress-$index-collapsed")
      if (clear) {
        composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
      } else {
        assertions.checkSucceeds {
          receipt.assertIsDisplayed().assert(hasText("Progress Card").not())
          receipt.performClick()
          val raw = composeRule.onNode(hasClickAction() and hasText("Mcp Openclaw Dispatch Action", substring = true))
          raw.assertIsDisplayed().performClick()
          composeRule.onNodeWithText(output).assertIsDisplayed()
          capture("live-wrapped-progress-output")
          raw.performClick()
          receipt.performClick()
        }
      }
    }
    for (session in listOf(OTHER_SESSION, SESSION)) {
      composeRule.runOnIdle { model.switchChatSession(session, "main") }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty() } }
    }
    showToolResults(emptyList())
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"retired-exec","args":{"command":"printf retained"}}}""")
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:retired-exec","toolCallId":"retired-exec","name":"exec","kind":"tool","phase":"start","title":"Exec","status":"running","meta":"print text, `printf retained`","commandBearing":true}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "retired-exec" && it.activity?.status == "running" } } }
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).assert(hasText("Running commands"))
    val retainedMessages = composeRule.runOnIdle { model.chatMessages.value.toList() }
    composeRule.runOnIdle { controller.onDisconnected("Disconnected") }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.isEmpty() } }
    composeRule.runOnIdle { assertEquals(retainedMessages, model.chatMessages.value) }
    capture("retired-live-command")
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).assert(hasText("Commands"))
  }

  @Test
  fun completedDashboardWorkHidesMixedCommentaryUntilExpanded() {
    composeRule.runOnIdle {
      val messages = model.chatMessages.value
      assertEquals(listOf("user", "assistant", "assistant", "toolresult", "assistant"), messages.map { it.role })
      assertEquals(listOf("text", "toolCall"), messages[2].content.map { it.type })
      assertEquals(
        "check-dashboard",
        messages[2]
          .content
          .last()
          .toolActivity
          ?.toolCallId,
      )
      assertEquals(
        "check-dashboard",
        messages[3]
          .content
          .single()
          .toolActivity
          ?.toolCallId,
      )
      assertEquals(
        OUTPUT,
        messages[3]
          .content
          .single()
          .toolActivity
          ?.result,
      )
    }
    val worked = composeRule.onNode(hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction())
    val command = composeRule.onNode(hasText(COMMAND) and hasClickAction())

    // Collect assertion failures so the original defect still produces both disclosure captures.
    capture("collapsed")
    assertions.checkSucceeds {
      composeRule.onNodeWithText(FINAL).assertIsDisplayed()
      worked.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      composeRule.onNodeWithText(MIXED, useUnmergedTree = true).assertDoesNotExist()
      composeRule.onNodeWithText(EARLIER, useUnmergedTree = true).assertDoesNotExist()
      composeRule.onNodeWithText(COMMAND, useUnmergedTree = true).assertDoesNotExist()
    }

    worked.performClick()
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).performClick()
    capture("expanded")
    assertions.checkSucceeds {
      worked.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
      composeRule.onNodeWithText(EARLIER).assertIsDisplayed()
      composeRule.onNodeWithText(MIXED).assertIsDisplayed()
      command.assertIsDisplayed()
      composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    }
    command.performClick()
    capture("command-output")
    assertions.checkSucceeds { composeRule.onNodeWithText(OUTPUT).assertIsDisplayed() }
    command.performClick()

    worked.performClick()
    capture("collapsed-again")
    assertions.checkSucceeds {
      composeRule.onNodeWithText(FINAL).assertIsDisplayed()
      worked.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      composeRule.onNodeWithText(MIXED, useUnmergedTree = true).assertDoesNotExist()
      composeRule.onNodeWithText(EARLIER, useUnmergedTree = true).assertDoesNotExist()
      composeRule.onNodeWithText(COMMAND, useUnmergedTree = true).assertDoesNotExist()
      composeRule.onNodeWithText(OUTPUT, useUnmergedTree = true).assertDoesNotExist()
    }
    for ((kind, arguments, label) in listOf(
      Triple("plan", """{"plan":[{"step":"Inspect source","status":"completed"},{"step":"Build APK","status":"in_progress"}]}""", "Progress updated — 1/2 · Build APK"),
      Triple("wrapped-plan", """{"plan":[{"step":"Inspect wrapped task","status":"in_progress"}]}""", "Progress updated — 0/1 · Inspect wrapped task"),
      Triple("note", """{"markdown":"Checking the Android build."}""", "Progress note updated"),
      Triple("legacy", """{"explanation":"Finishing the retained plan","plan":[{"step":"Inspect retained report","status":"completed"},{"step":"Build retained APK","status":"in_progress"}]}""", "Plan updated"),
      Triple("poll", """{"action":"poll","sessionId":"process-proof"}""", "Process finished with useful output."),
      Triple("write", """{"action":"write","sessionId":"process-proof","data":"status"}""", "Input was delivered."),
    )) {
      val id = "standalone-$kind"
      val toolName =
        when (kind) {
          "legacy" -> "update_plan"
          "poll", "write" -> "process"
          else -> "progress_card"
        }
      val wireName = if (kind == "wrapped-plan") "mcp__openclaw__dispatch_action" else toolName
      val wireArguments = if (kind == "wrapped-plan") """{"id":"progress_card","args":$arguments}""" else arguments
      val output = if (toolName == "progress_card") "Receipt acknowledged" else label
      val resultItems =
        if (kind == "wrapped-plan") {
          """[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed","commandBearing":false}]"""
        } else if (kind == "write") {
          """[{"itemId":"tool:$id","toolCallId":"$id","name":"process","kind":"tool","phase":"end","title":"Process","status":"completed"}]"""
        } else {
          "[]"
        }
      val callItems = if (kind == "wrapped-plan") resultItems else "[]"
      val call = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"$wireName","arguments":$wireArguments}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject
      showToolResults(
        listOf(call, toolResult("$id-result", wireName, output, false, toolCallId = id)),
        activity = Json.parseToJsonElement("""[{"messageId":"$id-start","items":$callItems},{"messageId":"$id-result","items":$resultItems}]""").jsonArray,
      )
      if (toolName == "progress_card") {
        capture("$id-collapsed")
        val receiptGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
        assertions.checkSucceeds { receiptGroup.assertIsDisplayed().assert(hasText("Progress Card").not()) }
        composeRule.onNodeWithText(label).assertDoesNotExist()
        receiptGroup.performClick()
        capture("$id-receipt")
        assertions.checkSucceeds { composeRule.onNodeWithText(label).assertIsDisplayed().assert(hasClickAction().not()) }
        receiptGroup.performClick()
      }
      if (kind != "plan") {
        showToolResults(
          listOf(call, toolResult("$id-result", wireName, output, false, toolCallId = id), toolResult("$id-command", "exec", OUTPUT, false)),
          activity = Json.parseToJsonElement("""[{"messageId":"$id-start","items":$callItems},{"messageId":"$id-result","items":$resultItems},{"messageId":"$id-command","items":[{"itemId":"tool:$id-command","toolCallId":"$id-command","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed"}]}]""").jsonArray,
        )
      }
      if (toolName == "process") {
        val loaded = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
        loaded.assert(hasText(if (kind == "write") "Ran commands, Process" else "Ran commands"))
      }
      val liveMessages = composeRule.runOnIdle { model.chatMessages.value.toList() }
      assertTrue(liveMessages.any { it.activity != null })
      reloadCachedHistory()
      val cachedMessages = composeRule.runOnIdle { model.chatMessages.value.toList() }
      assertEquals(liveMessages.map { it.role to it.timestampMs }, cachedMessages.map { it.role to it.timestampMs })
      assertEquals(liveMessages.flatMap { it.content }.mapNotNull { it.toolActivity?.toolCallId }, cachedMessages.flatMap { it.content }.mapNotNull { it.toolActivity?.toolCallId })
      assertTrue(cachedMessages.all { it.entryId == null })
      val cachedTools = cachedMessages.flatMap { it.content }.mapNotNull { it.toolActivity }
      assertTrue(cachedMessages.isNotEmpty() && cachedMessages.all { it.activity == null })
      assertTrue(cachedTools.isNotEmpty() && cachedTools.all { it.activity == null && !it.activityPrepared })
      val rawArguments = Json.parseToJsonElement(arguments).jsonObject
      val retainedArguments =
        when (kind) {
          "legacy" -> JsonObject(mapOf("plan" to rawArguments.getValue("plan")))
          "poll", "write" -> null
          else -> rawArguments
        }
      assertions.checkSucceeds { assertTrue(cachedTools.any { it.name == toolName && it.arguments == retainedArguments }) }
      capture("cached-$kind-collapsed")
      val cachedGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
      cachedGroup.assertIsDisplayed()
      assertions.checkSucceeds {
        cachedGroup.assert(hasText("Progress Card", substring = true).not())
        if (toolName == "process") cachedGroup.assert(hasText("Process", substring = true).not())
        if (kind != "plan") {
          cachedGroup.assert(hasText("Commands"))
        }
      }
      cachedGroup.performClick()
      if (toolName != "progress_card") {
        val legacyResult = composeRule.onNode(hasClickAction() and hasText(if (kind == "legacy") "Update Plan" else "Process", substring = true) and hasText(nativeString("Tool activity")).not())
        legacyResult.performClick()
        capture("cached-$kind-receipt")
        composeRule.onNodeWithText(label).assertIsDisplayed()
        legacyResult.performClick()
      } else {
        capture("cached-$kind-receipt")
        assertions.checkSucceeds { composeRule.onNodeWithText(label).assertIsDisplayed().assert(hasClickAction().not()) }
      }
      cachedGroup.performClick()
    }
    for ((kind, args, failed) in listOf(
      Triple("clear", "{}", false),
      Triple("note", """{"markdown":"Completed note retained."}""", false),
      Triple("error", "{}", true),
      Triple("unknown", "{}", false),
      Triple("live-note", """{"markdown":"Retained live note."}""", false),
      Triple("live-clear", "{}", false),
    )) {
      if (kind.startsWith("live-")) {
        for (session in listOf(OTHER_SESSION, SESSION)) {
          composeRule.runOnIdle { model.switchChatSession(session, "main") }
          composeRule.waitUntil { composeRule.runOnIdle { model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty() } }
        }
      }
      val id = "finished-$kind"
      val prompt = Json.parseToJsonElement("""{"role":"user","content":"Check the completed task.","timestamp":1783555001000,"__openclaw":{"id":"$id-user","runId":"$id"}}""").jsonObject
      val call = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"progress_card","arguments":$args}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start","runId":"$id"}}""").jsonObject
      val result =
        toolResult(
          "$id-result",
          "progress_card",
          if (failed) {
            "Finished validation failed."
          } else if (kind == "clear" || kind == "live-clear") {
            "Progress card cleared"
          } else {
            "Progress card updated"
          },
          failed,
          toolCallId = id,
          runId = id,
        )
      val answer = Json.parseToJsonElement("""{"role":"assistant","content":"Final answer retained.","phase":"final_answer","timestamp":1783555003000,"__openclaw":{"id":"$id-final","runId":"$id"}}""").jsonObject
      val items = if (failed) """[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"failed","commandBearing":false}]""" else "[]"
      val resultOnly = kind == "unknown" || kind.startsWith("live-")
      showToolResults(if (resultOnly) listOf(prompt, result, answer) else listOf(prompt, call, result, answer), activity = if (resultOnly) Json.parseToJsonElement("""[{"messageId":"$id-result","items":[]}]""").jsonArray else Json.parseToJsonElement("""[{"messageId":"$id-start","items":$items},{"messageId":"$id-result","items":$items}]""").jsonArray)
      if (resultOnly) {
        composeRule.runOnIdle {
          assertEquals(
            null,
            model.chatMessages.value[1]
              .content
              .single()
              .toolActivity!!
              .arguments,
          )
        }
      }
      if (kind.startsWith("live-")) {
        composeRule.runOnIdle {
          controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"progress_card","toolCallId":"$id","args":$args}}""")
          controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed","commandBearing":false,"hideFromChannelProgress":true}}""")
          controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"result","name":"progress_card","toolCallId":"$id","isError":false}}""")
        }
        composeRule.waitUntil {
          composeRule.runOnIdle {
            model.chatToolActivities.value
              .singleOrNull()
              ?.let { it.toolCallId == id && it.isComplete } == true
          }
        }
        composeRule.runOnIdle {
          assertEquals(
            Json.parseToJsonElement(args).jsonObject,
            model.chatToolActivities.value
              .single()
              .args,
          )
          assertEquals(
            null,
            model.chatMessages.value[1]
              .content
              .single()
              .toolActivity!!
              .arguments,
          )
          assertTrue(model.chatPendingToolCalls.value.isEmpty())
        }
        if (kind == "live-clear") {
          val retained = composeRule.runOnIdle { model.chatMessages.value.toList() }
          composeRule.runOnIdle { controller.onDisconnected("Disconnected") }
          composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.isEmpty() } }
          composeRule.runOnIdle { assertEquals(retained, model.chatMessages.value) }
        }
      }
      val workedMatcher = hasText(nativeString("Worked for \$duration", "2s")) and hasClickAction()
      val worked = composeRule.onNode(workedMatcher)
      capture("$id-collapsed")
      composeRule.onNodeWithText("Final answer retained.").assertIsDisplayed()
      worked.assertDoesNotExist()
      if (kind == "clear" || kind == "live-clear") {
        composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
      } else {
        val activity = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
        activity.performClick()
        if (failed) {
          composeRule.onNode(hasText(nativeString("Failed")) and hasClickAction()).performClick()
          composeRule.onNodeWithText("Finished validation failed.").assertIsDisplayed()
        } else {
          composeRule.onNodeWithText(nativeString(if (kind == "unknown") "Progress update" else "Progress note updated")).assertIsDisplayed().assert(hasClickAction().not())
        }
        capture("$id-content")
        composeRule.onNodeWithText("Final answer retained.").assertIsDisplayed()
      }
    }
    val source =
      Json
        .parseToJsonElement(HISTORY)
        .jsonObject
        .getValue("messages")
        .jsonArray
    val commandCall = source[2].jsonObject.let { JsonObject(it + ("content" to JsonArray(it.getValue("content").jsonArray.filter { part -> part.jsonObject["type"]?.jsonPrimitive?.content == "toolCall" }))) }
    showToolResults(listOf(source[0].jsonObject, commandCall, source[3].jsonObject, source[4].jsonObject), activity = Json.parseToJsonElement("""[{"messageId":"work-result","items":[{"itemId":"tool:check-dashboard","toolCallId":"check-dashboard","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","commandBearing":true}]}]""").jsonArray)
    val toolOnlyWorked = composeRule.onNode(hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction())
    capture("tool-only-command-collapsed")
    toolOnlyWorked.assertDoesNotExist()
    val direct = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    direct.assertIsDisplayed().assert(hasText("Ran commands"))
    direct.performClick()
    composeRule.onNode(hasText(COMMAND) and hasClickAction()).performClick()
    composeRule.onNodeWithText(OUTPUT).assertIsDisplayed()
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    capture("tool-only-command-output")
  }

  @Test
  fun completedWorkSummaryKeepsEarlierToolFailureVisible() {
    val response = Json.parseToJsonElement(HISTORY).jsonObject
    val failure = "The optional dashboard check was denied."
    val revised =
      response.getValue("messages").jsonArray.mapIndexed { index, message ->
        if (index == 3) {
          JsonObject(message.jsonObject + mapOf("content" to JsonPrimitive(failure), "isError" to JsonPrimitive(true)))
        } else {
          message
        }
      }
    historyResponse = JsonObject(response + ("messages" to JsonArray(revised))).toString()
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil {
      composeRule.runOnIdle {
        !model.chatHistoryLoading.value && model.chatMessages.value
          .getOrNull(3)
          ?.content
          ?.singleOrNull()
          ?.toolActivity
          ?.isError == true
      }
    }

    val worked = composeRule.onNode(hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction())
    capture("completed-tool-failure-collapsed")
    worked.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    composeRule.onNodeWithText(failure, useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("1 tool failed"), useUnmergedTree = true).assertIsDisplayed()

    worked.performClick()
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).performClick()
    composeRule.onNode(hasText(COMMAND) and hasClickAction()).performClick()
    composeRule.onNodeWithText(failure).assertIsDisplayed()
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
  }

  @Test
  fun hiddenInputTurnsKeepTheirOwnFinalReplies() {
    historyResponse = HIDDEN_TURNS_HISTORY
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil {
      composeRule.runOnIdle {
        !model.chatHistoryLoading.value && model.chatMessages.value.size == 4 &&
          model.chatMessages.value
            .last()
            .content
            .singleOrNull()
            ?.text == SECOND_FINAL
      }
    }
    capture("hidden-turns")
    assertions.checkSucceeds {
      composeRule.onNodeWithText(FIRST_FINAL).assertIsDisplayed()
      composeRule.onNodeWithText(SECOND_FINAL).assertIsDisplayed()
      composeRule.onNode(hasText(nativeString("Worked for \$duration", "2s")) and hasClickAction()).assertDoesNotExist()
      composeRule.onNode(hasText(nativeString("Worked for \$duration", "5s")) and hasClickAction()).assertDoesNotExist()
      assertEquals(2, composeRule.onAllNodes(hasText(nativeString("Tool activity")) and hasClickAction()).fetchSemanticsNodes().size)
    }
  }

  @Test
  fun earlierTextAndToolResultReplacementRefreshesAnUnchangedTail() {
    val original = composeRule.runOnIdle { model.chatMessages.value }
    val worked = composeRule.onNode(hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction())
    val command = composeRule.onNode(hasText(COMMAND) and hasClickAction())
    worked.performClick()
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).performClick()
    command.performClick()
    composeRule.onNodeWithText(OUTPUT).assertIsDisplayed()
    capture("replacement-before")

    val response = Json.parseToJsonElement(HISTORY).jsonObject
    val revised =
      response.getValue("messages").jsonArray.mapIndexed { index, message ->
        when (index) {
          1 -> JsonObject(message.jsonObject + ("content" to JsonPrimitive(REVISED_EARLIER)))
          3 -> JsonObject(message.jsonObject + ("content" to JsonPrimitive(REVISED_OUTPUT)))
          else -> message
        }
      }
    historyResponse = JsonObject(response + ("messages" to JsonArray(revised))).toString()
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil {
      composeRule.runOnIdle {
        !model.chatHistoryLoading.value &&
          model.chatMessages.value
            .getOrNull(1)
            ?.content
            ?.singleOrNull()
            ?.text == REVISED_EARLIER &&
          model.chatMessages.value
            .getOrNull(3)
            ?.content
            ?.singleOrNull()
            ?.toolActivity
            ?.result == REVISED_OUTPUT
      }
    }
    composeRule.runOnIdle {
      val replacement = model.chatMessages.value
      assertEquals(original.map { it.id }, replacement.map { it.id })
      assertEquals(original.map { it.entryId }, replacement.map { it.entryId })
      assertEquals(original.size, replacement.size)
      assertEquals(original.last(), replacement.last())
    }
    capture("replacement-after")
    worked.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    composeRule.onNodeWithText(REVISED_EARLIER).assertIsDisplayed()
    composeRule.onNodeWithText(REVISED_OUTPUT).assertIsDisplayed()
    composeRule.onNodeWithText(EARLIER, useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNodeWithText(OUTPUT, useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    worked.performClick()
    for (wrapped in listOf(false, true)) {
      for (prepared in listOf(true, false)) {
        val id = "search-$wrapped-$prepared"
        val name = if (wrapped) "tool_call" else "web_search"
        val args = if (wrapped) """{"id":"web_search","args":{"query":"Android build notes"}}""" else """{"query":"Android build notes"}"""
        val call = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"$name","arguments":$args}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject
        showToolResults(
          listOf(call, toolResult("$id-result", name, "Search result retained.", false, toolCallId = id)),
          activity = if (prepared) Json.parseToJsonElement("""[{"messageId":"$id-result","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"web_search","kind":"tool","phase":"end","title":"Web Search","status":"completed"}]}]""").jsonArray else null,
        )
        capture("$id-collapsed")
        val searchGroup = composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity")))
        searchGroup.assert(hasText(if (prepared) "Searched" else "Searches"))
        searchGroup.performClick()
        val search = composeRule.onNode(hasClickAction() and hasText("Web Search", substring = true))
        search.performClick()
        composeRule.onNodeWithText("Search result retained.").assertIsDisplayed()
        capture("$id-output")
        search.performClick()
        searchGroup.performClick()
      }
    }
    for ((index, activity) in listOf(
      """[{"messageId":"delta-search-0-result","items":[{"itemId":"tool:delta-search-0","toolCallId":"delta-search-0","name":"tool_call","kind":"tool","phase":"end","title":"Tool Call","status":"completed","commandBearing":false}]}]""",
      """[{"messageId":"delta-search-1-result","items":[{"itemId":"tool:delta-search-1","toolCallId":"delta-search-1","name":"tool_call","kind":"tool","phase":"end","title":"Tool Call","summary":"Outcome unknown","commandBearing":false}]}]""",
      """[{"messageId":"delta-search-2-result","items":[{"itemId":"tool:delta-search-2","toolCallId":"delta-search-2","name":"tool_call","kind":"tool","phase":"end","title":"Tool Call","status":"failed","commandBearing":false}]}]""",
      """[{"messageId":"delta-search-3-result","items":[{"itemId":"tool:delta-search-3","toolCallId":"delta-search-3","name":"Tool","kind":"tool","phase":"end","title":"Tool","status":"completed","commandBearing":false}]}]""",
      """[{"messageId":"delta-search-4-result","items":[{"itemId":"tool:delta-search-4","toolCallId":"delta-search-4","name":"dispatch_action","kind":"tool","phase":"end","title":"Tool Call","status":"completed","commandBearing":false}]}]""",
      """[{"messageId":"delta-search-5-result","items":[{"itemId":"tool:delta-search-5","toolCallId":"delta-search-5","name":"tool_call","kind":"tool","phase":"end","title":"Tool Call","status":"completed","commandBearing":false}]}]""",
    ).withIndex()) {
      val id = "delta-search-$index"
      val dispatcher =
        when (index) {
          4 -> "mcp__openclaw__dispatch_action"
          5 -> "mcp_openclaw_tool_call"
          else -> "tool_call"
        }
      val call = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"$dispatcher","arguments":{"id":"web_search","args":{"query":"Android build notes"}}}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject
      showToolResults(listOf(call), cursor = "$id-before")
      val earlier = composeRule.runOnIdle { model.chatMessages.value.single() }
      val result = JsonObject(toolResult("$id-result", dispatcher, "Search result retained.", index == 2, toolCallId = id).filterKeys { (index != 1 || it != "isError") && (index != 3 || it != "toolName") })
      historyResponse = """{"kind":"delta","messages":[{"sessionKey":"$SESSION","agentId":"main","message":$result}],"deltaCursor":"$id-after","sessionInfo":{"sessionId":"completed-work-proof"},"activity":$activity}"""
      composeRule.runOnIdle { model.refreshChat() }
      composeRule.waitUntil {
        composeRule.runOnIdle { !model.chatHistoryLoading.value && model.chatMessages.value.map { it.entryId } == listOf("$id-start", "$id-result") }
      }
      composeRule.runOnIdle {
        assertEquals(
          earlier.id,
          model.chatMessages.value
            .first()
            .id,
        )
        assertions.checkSucceeds {
          assertEquals(
            "web_search",
            model.chatMessages.value
              .first()
              .content
              .single()
              .toolActivity
              ?.name,
          )
        }
        assertEquals(
          when (index) {
            3 -> "Tool"
            4 -> "dispatch_action"
            else -> "tool_call"
          },
          model.chatMessages.value
            .last()
            .activity
            ?.single()
            ?.name,
        )
      }
      capture("result-only-delta-$index-collapsed")
      val group = composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity")))
      assertions.checkSucceeds { group.assert(hasText(listOf("Searched", "Outcome unknown", "Tool Call (failed)", "Searched", "Searched", "Searched")[index])) }
      group.performClick()
      val displayedName =
        completedToolDisplayName(
          composeRule.runOnIdle {
            model.chatMessages.value
              .first()
              .content
              .single()
              .toolActivity!!
              .name
          },
        )
      val output = composeRule.onNode(hasClickAction() and hasText(displayedName, substring = true) and hasText(nativeString("Tool activity")).not())
      output.performClick()
      composeRule.onNodeWithText("Search result retained.").assertIsDisplayed()
      capture("result-only-delta-$index-output")
      output.performClick()
      group.performClick()
      if (index >= 4) {
        reloadCachedHistory()
        capture("result-only-delta-$index-offline")
        val cachedGroup = composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity")))
        assertions.checkSucceeds { cachedGroup.assert(hasText("Searches")) }
        cachedGroup.performClick()
        val cachedOutput = composeRule.onNode(hasClickAction() and hasText(displayedName, substring = true) and hasText(nativeString("Tool activity")).not())
        cachedOutput.performClick()
        composeRule.onNodeWithText("Search result retained.").assertIsDisplayed()
        capture("result-only-delta-$index-offline-output")
        cachedOutput.performClick()
        cachedGroup.performClick()
      }
    }
  }

  @Test
  fun earlierCompletedDisclosureSurvivesLaterLiveUpdates() {
    val response = Json.parseToJsonElement(HISTORY).jsonObject
    val nextUser =
      Json.parseToJsonElement(
        """{"role":"user","content":"Check the next item.","timestamp":1783555005000,"__openclaw":{"id":"next-user"}}""",
      )
    historyResponse =
      JsonObject(response + ("messages" to JsonArray(response.getValue("messages").jsonArray + nextUser))).toString()
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil {
      composeRule.runOnIdle { !model.chatHistoryLoading.value && model.chatMessages.value.size == 6 }
    }
    val workedMatcher = hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction()
    composeRule.onNode(workedMatcher).performClick()
    for (text in listOf("Checking next.", "Checking the next result.")) {
      composeRule.runOnIdle {
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"assistant","data":{"text":"$text"}}""")
        controller.handleGatewayEvent(
          "agent",
          """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"read","toolCallId":"next-tool"}}""",
        )
      }
      composeRule.waitUntil {
        composeRule.runOnIdle { model.chatStreamingAssistant.value?.text == text && model.chatPendingToolCalls.value.size == 1 }
      }
      composeRule.onNode(hasScrollToIndexAction()).performScrollToNode(workedMatcher)
      composeRule.onNode(workedMatcher).assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
      composeRule.onNodeWithText(EARLIER).assertIsDisplayed()
    }
    capture("earlier-expanded-during-stream")
    composeRule.onNode(workedMatcher).performClick()
    composeRule.onNode(workedMatcher).assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText(EARLIER, useUnmergedTree = true).assertDoesNotExist()
  }

  @Test
  fun sessionSwitchResetsDisclosureEvenWhenHistoryKeysMatch() {
    val worked = composeRule.onNode(hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction())
    worked.performClick()
    val tools = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    tools.performClick()
    worked.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    for (session in listOf(OTHER_SESSION, SESSION)) {
      composeRule.runOnIdle { model.switchChatSession(session, "main") }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatSessionKey.value == session && !model.chatHistoryLoading.value &&
            model.chatMessages.value.size == 5 && model.chatMessages.value
              .last()
              .entryId == "work-final"
        }
      }
      worked.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      composeRule.onNodeWithText(FINAL).assertIsDisplayed()
      composeRule.onNodeWithText(EARLIER, useUnmergedTree = true).assertDoesNotExist()
      worked.performClick()
      tools.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      tools.performClick()
      worked.performClick()
    }
    capture("session-disclosure-reset")
  }

  @Test
  fun chatErrorNoticeShowsTheRecoveryInstructionWithoutEllipsis() {
    val error =
      "The requested operation could not finish because the selected resource is unavailable. " +
        "Open the resource settings, select an available resource, then retry your message."
    composeRule.runOnIdle {
      controller.handleGatewayEvent(
        "chat",
        buildJsonObject {
          put("sessionKey", SESSION)
          put("state", "error")
          put("errorMessage", error)
        }.toString(),
      )
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatError.value == error } }
    capture("recovery-notice")
    val notice = composeRule.onNodeWithText(error, useUnmergedTree = true).assertIsDisplayed()
    val layouts = mutableListOf<TextLayoutResult>()
    notice.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
    val layout = layouts.single()
    assertTrue("Recovery instructions must wrap, not disappear after the first line", layout.lineCount > 1)
    assertTrue("Every recovery line must be laid out", !layout.hasVisualOverflow)
    assertEquals(error.length, layout.getLineEnd(layout.lineCount - 1, visibleEnd = true))
    assertTrue((0 until layout.lineCount).none(layout::isLineEllipsized))
  }

  @Test
  fun collapsedCommandFailureIsVisibleWithoutOpeningItsOutput() {
    showToolResults(listOf(toolResult("command-error", "exec", "Command could not finish.", isError = true)))
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).performClick()
    val row = composeRule.onNode(hasClickAction() and hasText(nativeString("Failed")))
    capture("failed-command-collapsed")
    row.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText("Command could not finish.", useUnmergedTree = true).assertDoesNotExist()
    row.performClick()
    composeRule.onNodeWithText("Command could not finish.").assertIsDisplayed()
    row.performClick()
    row.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText("Command could not finish.", useUnmergedTree = true).assertDoesNotExist()
  }

  @Test
  fun collapsedBlankReadFailureRemainsInspectable() {
    val cases =
      listOf(
        Triple("read", "", nativeString("No output — tool failed.")),
        Triple("mcp__openclaw__progress_card", "validation error", "validation error"),
        Triple("mcp_openclaw_tool_call", "wrapped validation error", "wrapped validation error"),
      )
    for ((index, case) in cases.withIndex()) {
      val (name, result, expected) = case
      val id = "inspectable-error-$index"
      val calls =
        if (name == "mcp_openclaw_tool_call") {
          listOf(Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"$name","arguments":{"id":"progress_card","args":{"markdown":"Check files"}}}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject)
        } else {
          emptyList()
        }
      showToolResults(
        calls + toolResult(id, name, result, isError = true),
        activity = if (index == 2) Json.parseToJsonElement("""[{"messageId":"$id-start","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"failed","commandBearing":false}]},{"messageId":"$id","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"failed","commandBearing":false}]}]""").jsonArray else null,
      )
      val group = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
      group.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      group.performClick()
      val row = composeRule.onNode(hasClickAction() and hasText(nativeString("Failed")))
      capture(
        when (index) {
          0 -> "failed-read-collapsed"
          1 -> "failed-prefixed-progress-collapsed"
          else -> "failed-wrapped-progress-collapsed"
        },
      )
      row.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      if (name == "read") row.assert(hasText("Read"))
      composeRule.onNodeWithText(expected, useUnmergedTree = true).assertDoesNotExist()
      row.performClick()
      composeRule.onNodeWithText(expected).assertIsDisplayed()
      row.performClick()
      group.performClick()
      group.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      if (index == 2) {
        reloadCachedHistory()
        val cachedGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
        cachedGroup.performClick()
        val cachedRow = composeRule.onNode(hasClickAction() and hasText(nativeString("Failed")))
        cachedRow.performClick()
        composeRule.onNodeWithText(expected).assertIsDisplayed()
        capture("failed-wrapped-progress-offline-output")
        cachedRow.performClick()
        cachedGroup.performClick()
      }
    }
    for (name in listOf("update_plan", "progress_card")) {
      showToolResults(listOf(toolResult("empty-orphan-$name", name, " \n\t", isError = false)))
      composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    }
    val resultOnlyCases =
      listOf(
        Triple("update_plan", "Update Plan", "Plan updated"),
        Triple("mcp__openclaw__progress_card", "Mcp Openclaw Progress Card", "Progress card cleared"),
        Triple("progress_card", "Progress update", "Progress card updated (rev 7, 1/2 done)"),
      )
    for ((index, case) in resultOnlyCases.withIndex()) {
      val (name, displayName, output) = case
      showToolResults(listOf(toolResult("result-only-alias-$index", name, output, isError = false)))
      composeRule.runOnIdle {
        val message = model.chatMessages.value.single()
        assertEquals("toolresult", message.role)
        assertEquals(null, message.activity)
        val tool = checkNotNull(message.content.single().toolActivity)
        assertEquals(null, tool.arguments)
        assertEquals(output, tool.result)
        assertTrue(model.chatToolActivities.value.isEmpty())
      }
      capture("result-only-alias-$index-collapsed")
      assertions.checkSucceeds {
        val group = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
        group.assertIsDisplayed().assert(hasText(displayName, substring = true).not())
        group.performClick()
        if (name == "progress_card") {
          composeRule.onNodeWithText(displayName).assertIsDisplayed().assert(hasClickAction().not())
          composeRule.onNodeWithText(nativeString("Progress cleared"), useUnmergedTree = true).assertDoesNotExist()
          composeRule.onNodeWithText(output, useUnmergedTree = true).assertDoesNotExist()
          capture("result-only-canonical-neutral-receipt")
        } else {
          val row = composeRule.onNode(hasClickAction() and hasText(displayName))
          row.assertIsDisplayed()
          row.performClick()
          capture("result-only-alias-$index-output")
          composeRule.onNodeWithText(output).assertIsDisplayed()
          row.performClick()
        }
        group.performClick()
      }
    }
    val preparedWrappers =
      listOf(
        Triple("mcp__openclaw__dispatch_action", "exec", "Wrapped command finished."),
        Triple("mcp_openclaw_tool_call", "progress_card", "Progress card updated (rev 7, 1/2 done)"),
      )
    for ((index, case) in preparedWrappers.withIndex()) {
      val (rawName, semanticName, output) = case
      val id = "prepared-wrapper-$index"
      val title = if (semanticName == "exec") "Exec" else "Progress Card"
      val rawDisplayName = if (semanticName == "exec") "Mcp Openclaw Dispatch Action" else "Mcp Openclaw Tool Call"
      showToolResults(
        listOf(toolResult(id, rawName, output, isError = false)),
        activity = Json.parseToJsonElement("""[{"messageId":"$id","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"$semanticName","kind":"tool","phase":"end","title":"$title","status":"completed"}]}]""").jsonArray,
      )
      composeRule.runOnIdle {
        val message = model.chatMessages.value.single()
        assertEquals("toolresult", message.role)
        assertEquals(semanticName, message.activity?.single()?.name)
        val tool = checkNotNull(message.content.single().toolActivity)
        assertEquals(rawName, tool.name)
        assertEquals(null, tool.arguments)
        assertEquals(output, tool.result)
        assertTrue(model.chatToolActivities.value.isEmpty())
      }
      val group = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
      group.assertIsDisplayed()
      capture("prepared-wrapper-$index-collapsed")
      assertions.checkSucceeds {
        if (semanticName == "exec") group.assert(hasText("Ran commands")) else group.assert(hasText("Progress Card").not())
      }
      group.performClick()
      val row = composeRule.onNode(hasClickAction() and hasText(rawDisplayName))
      row.assertIsDisplayed().performClick()
      composeRule.onNodeWithText(output).assertIsDisplayed()
      capture("prepared-wrapper-$index-output")
      row.performClick()
      group.performClick()
    }
  }

  @Test
  fun collapsedMixedToolGroupExposesFailureAndKeepsSuccessfulRowsNeutral() {
    showToolResults(
      listOf(
        toolResult("read-ok", "read", "Read succeeded.", isError = false),
        toolResult("command-error", "exec", "Command could not finish.", isError = true),
      ),
    )
    val group = composeRule.onNode(hasClickAction() and hasText(nativeString("Tool error")))
    capture("failed-group-collapsed")
    group.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText(nativeString("Failed"), useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNodeWithText("Command could not finish.", useUnmergedTree = true).assertDoesNotExist()
    group.performClick()
    val failed = composeRule.onNode(hasClickAction() and hasText(nativeString("Failed")))
    failed.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNode(hasClickAction() and hasText("Read")).assert(hasText(nativeString("Failed")).not())
    failed.performClick()
    composeRule.onNodeWithText("Command could not finish.").assertIsDisplayed()
    failed.performClick()
    group.performClick()
    group.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText(nativeString("Failed"), useUnmergedTree = true).assertDoesNotExist()
  }

  @Test
  fun successfulToolGroupDoesNotClaimFailure() {
    val historyCall =
      Json
        .parseToJsonElement(
          """{"role":"assistant","content":[{"type":"toolCall","id":"history-exec","name":"exec","arguments":{"command":"printf history-ready"}}],"timestamp":1783555002000,"__openclaw":{"id":"history-start","runId":"history-run"}}""",
        ).jsonObject
    showToolResults(listOf(historyCall), activity = Json.parseToJsonElement("""[{"messageId":"history-start","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"end","title":"Exec","meta":"print text, `printf history-ready`","commandBearing":true,"unpairedCall":true}]}]""").jsonArray)
    capture("history-provisional")
    assertions.checkSucceeds { composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).assert(hasText("Commands")) }
    val terminalUnknown = Json.parseToJsonElement("""{"role":"toolResult","toolCallId":"history-exec","toolName":"exec","content":"history-ready","isError":false,"details":{"status":"completed","exitCode":143,"persistedDetailsTruncated":true,"originalDetailKeys":["exitReason"]},"timestamp":1783555002500,"__openclaw":{"id":"history-unknown","runId":"history-run"}}""").jsonObject
    showToolResults(listOf(historyCall, terminalUnknown), activity = Json.parseToJsonElement("""[{"messageId":"history-start","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown","meta":"print text, `printf history-ready`","commandBearing":true}]},{"messageId":"history-unknown","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown","meta":"print text, `printf history-ready`","commandBearing":true}]}]""").jsonArray)
    val unknownGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    unknownGroup.assert(hasText("Outcome unknown"))
    capture("history-terminal-unknown")
    unknownGroup.performClick()
    composeRule.onNode(hasText("printf history-ready") and hasClickAction()).performClick()
    composeRule.onNodeWithText("history-ready").assertIsDisplayed()
    composeRule.onNode(hasText("printf history-ready") and hasClickAction()).performClick()
    unknownGroup.performClick()
    val historyActivity =
      Json
        .parseToJsonElement(
          """[{"messageId":"history-start","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"start","title":"Run command","status":"running"}]}]""",
        ).jsonArray
    showToolResults(listOf(historyCall), activity = historyActivity)
    composeRule.runOnIdle {
      assertTrue("History-only work must have no live counterpart", model.chatToolActivities.value.isEmpty())
      assertTrue(model.chatPendingToolCalls.value.isEmpty())
    }
    val historyGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    historyGroup.assert(hasText("Running commands"))
    historyGroup.performClick()
    val historyCommand = composeRule.onNode(hasText("printf history-ready") and hasClickAction())
    historyCommand.performClick()
    capture("history-only-pending")
    val historyResult = toolResult("history-result", "exec", "history-ready", false, toolCallId = "history-exec", runId = "history-run")
    showToolResults(listOf(historyCall, historyResult), activity = historyActivity)
    composeRule.runOnIdle {
      assertTrue("A durable result must not create live telemetry", model.chatToolActivities.value.isEmpty())
      assertTrue(model.chatPendingToolCalls.value.isEmpty())
    }
    historyGroup.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    historyCommand.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    composeRule.onNodeWithText("history-ready").assertIsDisplayed()
    capture("history-only-settled")
    historyGroup.assert(hasText("Commands"))
    composeRule.onNodeWithText("Running commands").assertDoesNotExist()
    composeRule.onNodeWithText("Ran commands").assertDoesNotExist()
    val unrelatedCall =
      Json
        .parseToJsonElement(
          """{"role":"assistant","content":[{"type":"toolCall","id":"history-other","name":"exec","arguments":{"command":"printf other-ready"}}],"timestamp":1783555002600,"__openclaw":{"id":"history-other-start","runId":"history-run"}}""",
        ).jsonObject
    showToolResults(
      listOf(historyCall, historyResult, unrelatedCall),
      activity =
        Json
          .parseToJsonElement(
            """[{"messageId":"history-start","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"start","title":"Run command","status":"running"}]},{"messageId":"history-other-start","items":[{"itemId":"tool:history-other","toolCallId":"history-other","name":"exec","kind":"tool","phase":"start","title":"Run other command","status":"running"}]}]""",
          ).jsonArray,
    )
    composeRule.runOnIdle { assertTrue(model.chatToolActivities.value.isEmpty()) }
    historyGroup.assert(hasText("Running commands"))
    composeRule.onNodeWithText("history-ready").assertIsDisplayed()
    historyCommand.performClick()
    historyGroup.performClick()
    showToolResults(
      listOf(
        toolResult("read-ok", "read", "Read succeeded.", isError = false),
        toolResult("command-ok", "exec", "Command succeeded.", isError = false),
      ),
    )
    val group = composeRule.onNode(hasClickAction() and hasText("File reads, Commands"))
    group.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText(nativeString("Tool error"), useUnmergedTree = true).assertDoesNotExist()
    group.performClick()
    composeRule.onNodeWithText(nativeString("Failed"), useUnmergedTree = true).assertDoesNotExist()
    composeRule.onNode(hasClickAction() and hasText("Read")).performClick()
    composeRule.onNodeWithText("Read succeeded.").assertIsDisplayed()
    composeRule.onNode(hasClickAction() and hasText("Read")).performClick()
    group.performClick()
    for (rawError in listOf(false, true)) {
      val prefix = "unknown-$rawError"
      showToolResults(
        listOf(
          toolResult("$prefix-completed", "exec", "Command succeeded.", isError = false),
          toolResult("$prefix-result", "exec", "Retained uncertain output.", isError = rawError),
        ),
        activity =
          Json
            .parseToJsonElement(
              """[{"messageId":"$prefix-completed","items":[{"itemId":"tool:done","toolCallId":"$prefix-completed","kind":"tool","phase":"end","title":"Run command","status":"completed"}]},{"messageId":"$prefix-result","items":[{"itemId":"tool:unknown","toolCallId":"$prefix-result","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown"}]}]""",
            ).jsonArray,
      )
      capture("prepared-unknown-$rawError")
      composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assert(hasText("Ran commands, Outcome unknown"))
      composeRule.onNodeWithText(nativeString("Tool error"), useUnmergedTree = true).assertDoesNotExist()
      showToolResults(
        listOf(
          toolResult("$prefix-live-completed", "exec", "Command succeeded.", false),
          toolResult("$prefix-live-result", "exec", "Retained uncertain output.", rawError),
        ),
        activity = Json.parseToJsonElement("""[{"messageId":"$prefix-live-completed","items":[{"itemId":"tool:done","toolCallId":"$prefix-live-completed","kind":"tool","phase":"end","title":"Exec","status":"completed"}]}]""").jsonArray,
      )
      composeRule.runOnIdle {
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:$prefix-live-result","toolCallId":"$prefix-live-result","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown"}}""")
      }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "$prefix-live-result" && it.activity?.phase == "end" } } }
      capture("prepared-unknown-live-$rawError")
      composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assert(hasText("Ran commands, Outcome unknown"))
      composeRule.onNodeWithText(nativeString("Tool error"), useUnmergedTree = true).assertDoesNotExist()
      for (session in listOf(OTHER_SESSION, SESSION)) {
        composeRule.runOnIdle { model.switchChatSession(session, "main") }
        composeRule.waitUntil {
          composeRule.runOnIdle {
            model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty()
          }
        }
      }
    }
    showToolResults(
      listOf(toolResult("quiet-poll", "process", "Process finished with useful output.", isError = false)),
      activity = Json.parseToJsonElement("""[{"messageId":"quiet-poll","items":[]}]""").jsonArray,
    )
    val quiet = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    capture("quiet-poll-collapsed")
    quiet.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    quiet.assert(hasText(nativeString("Tool error")).not())
    quiet.performClick()
    val poll = composeRule.onNode(hasText("Process") and hasClickAction())
    poll.performClick()
    composeRule.onNodeWithText("Process finished with useful output.").assertIsDisplayed()
    capture("quiet-poll-output")
    poll.performClick()
    quiet.performClick()
    for ((prefix, secondRun, expectedSummary) in listOf(
      Triple("same", "read-run", null),
      Triple("cross", "other-run", "Read files"),
      Triple("suppressed-unknown", "read-run", "Outcome unknown"),
      Triple("suppressed-skipped", "read-run", "Read draft (skipped)"),
      Triple("live", null, "File reads"),
    )) {
      val firstRun = if (prefix == "live") null else "read-run"
      val suppressedReceipt = prefix.startsWith("suppressed-")
      val callId = if (suppressedReceipt) "$prefix-read" else "shared-read"
      val firstTitle =
        when (prefix) {
          "suppressed-unknown" -> "Outcome unknown"
          "suppressed-skipped" -> "Read draft"
          else -> "Read file"
        }
      val firstStatus =
        when (prefix) {
          "suppressed-unknown" -> "null"
          "suppressed-skipped" -> "\"skipped\""
          else -> "\"completed\""
        }
      val receiptItems =
        if (suppressedReceipt) {
          """[{"itemId":"tool:receipt","toolCallId":"$callId","name":"read","kind":"tool","phase":"end","title":"Read receipt","status":"completed","suppressChannelProgress":true}]"""
        } else {
          "[]"
        }
      val rows =
        listOf(
          toolResult("$prefix-first", "read", "First read detail", false, toolCallId = callId, runId = firstRun),
          buildJsonObject {
            put("role", "assistant")
            put("content", "Checking the read again")
            put("phase", "commentary")
            put("timestamp", 1783555002500L)
            put(
              "__openclaw",
              buildJsonObject {
                put("id", "$prefix-commentary")
                firstRun?.let { put("runId", it) }
              },
            )
          },
          toolResult("$prefix-second", "read", "Second read detail", false, toolCallId = callId, runId = secondRun),
        )
      val activity =
        if (prefix == "live") {
          null
        } else {
          Json
            .parseToJsonElement(
              """[{"messageId":"$prefix-first","items":[{"itemId":"tool:$callId","toolCallId":"$callId","name":"read","kind":"tool","phase":"end","title":"$firstTitle","status":$firstStatus}]},{"messageId":"$prefix-second","items":$receiptItems}]""",
            ).jsonArray
        }
      if (suppressedReceipt) {
        showToolResults(rows.take(1), activity = JsonArray(checkNotNull(activity).take(1)))
        composeRule.onNode(hasClickAction() and hasText(checkNotNull(expectedSummary))).assertIsDisplayed()
      }
      showToolResults(rows, activity = activity)
      if (suppressedReceipt) capture("$prefix-after-receipt")
      if (expectedSummary != null) {
        composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assertIsDisplayed().assert(hasText(expectedSummary))
      } else {
        composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assertIsDisplayed()
        composeRule.onNodeWithText("Read files").assertDoesNotExist()
        composeRule.onNodeWithText("File reads").assertDoesNotExist()
      }
      if (prefix == "live") {
        for ((index, hidden) in listOf(true, false, true).withIndex()) {
          composeRule.runOnIdle {
            controller.handleGatewayEvent(
              "agent",
              """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:shared-read","kind":"tool","phase":"update","title":"Read project","toolCallId":"shared-read","name":"read","status":"running","hideFromChannelProgress":$hidden}}""",
            )
          }
          composeRule.waitUntil {
            composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "shared-read" && it.activity?.hideFromChannelProgress == hidden } }
          }
          capture("duplicate-live-visibility-$index")
          if (hidden) {
            composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity"))).assertIsDisplayed()
            composeRule.onNodeWithText("File reads").assertDoesNotExist()
            composeRule.onNodeWithText("Reading files").assertDoesNotExist()
          } else {
            composeRule.onNode(hasClickAction() and hasText("File reads")).assertIsDisplayed()
            composeRule.onNodeWithText("Reading files").assertDoesNotExist()
          }
        }
      }
    }
    showToolResults(
      listOf(toolResult("hidden-command", "exec", " \n\t", isError = false)),
      activity = Json.parseToJsonElement("""[{"messageId":"hidden-command","items":[]}]""").jsonArray,
    )
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    for ((index, args) in listOf("""{"markdown":"","plan":[]}""", "{}", """{"markdown":""}""", """{"markdown":" \n\t"}""", "{}", "{}").withIndex()) {
      val id = "bare-clear-$index"
      val clearName =
        when (index) {
          4 -> "mcp__openclaw__dispatch_action"
          5 -> "mcp_openclaw_tool_call"
          else -> "progress_card"
        }
      val wireArgs = if (index >= 4) """{"id":"progress_card","args":$args}""" else args
      val bareClear = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"$clearName","arguments":$wireArgs}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject
      val clearItems = if (index >= 4) """[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed","commandBearing":false}]""" else "[]"
      showToolResults(
        listOf(bareClear, toolResult("$id-result", clearName, "Progress card cleared", false, toolCallId = id)),
        activity = Json.parseToJsonElement("""[{"messageId":"$id-start","items":$clearItems},{"messageId":"$id-result","items":$clearItems}]""").jsonArray,
      )
      val expected = if (index == 0) JsonObject(mapOf("plan" to JsonArray(emptyList()))) else JsonObject(emptyMap())
      capture("explicit-empty-clear-$index")
      assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist() }
      val messages = composeRule.runOnIdle { model.chatMessages.value.toList() }
      assertions.checkSucceeds {
        assertEquals(
          expected,
          messages
            .first()
            .content
            .single()
            .toolActivity
            ?.arguments,
        )
      }
      var restored = emptyList<ChatMessage>()
      drainWithMainLooper {
        val cache = ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases").transcriptCache()
        cache.saveTranscript(AndroidScreenshotFixture.gatewayId, "main", SESSION, messages)
        restored = cache.loadTranscript(AndroidScreenshotFixture.gatewayId, "main", SESSION)
      }
      assertions.checkSucceeds {
        assertEquals(
          expected,
          restored
            .first()
            .content
            .single()
            .toolActivity
            ?.arguments,
        )
      }
      if (index >= 4) {
        reloadCachedHistory()
        capture("explicit-empty-clear-$index-offline")
        assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist() }
      }
    }
    val prefixedClear = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"prefixed-clear","name":"mcp__openclaw__progress_card","arguments":{"markdown":"","plan":[]}}],"timestamp":1783555002000,"__openclaw":{"id":"prefixed-clear-start"}}""").jsonObject
    showToolResults(listOf(prefixedClear, toolResult("prefixed-clear-result", "mcp__openclaw__progress_card", "Progress card cleared", false, toolCallId = "prefixed-clear")))
    capture("prefixed-progress-clear")
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    val bearingCall = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"bearing-shell","name":"shell_command","arguments":{"command":"printf bearing-ready"}}],"timestamp":1783555002000,"__openclaw":{"id":"bearing-start"}}""").jsonObject
    val bearingResult = Json.parseToJsonElement("""{"role":"toolResult","toolCallId":"bearing-shell","toolName":"shell_command","content":"bearing-ready","isError":false,"timestamp":1783555002500,"__openclaw":{"id":"bearing-result"}}""").jsonObject
    showToolResults(listOf(bearingCall, bearingResult), activity = Json.parseToJsonElement("""[{"messageId":"bearing-start","items":[{"itemId":"tool:bearing-shell","toolCallId":"bearing-shell","name":"shell_command","kind":"tool","phase":"end","title":"Shell Command","status":"completed","meta":"printf bearing-ready","commandBearing":true}]},{"messageId":"bearing-result","items":[{"itemId":"tool:bearing-shell","toolCallId":"bearing-shell","name":"shell_command","kind":"tool","phase":"end","title":"Shell Command","status":"completed","meta":"printf bearing-ready","commandBearing":true}]}]""").jsonArray)
    val bearingGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    capture("command-bearing-completed")
    assertions.checkSucceeds { bearingGroup.assert(hasText("Ran commands")) }
    bearingGroup.performClick()
    composeRule.onNode(hasText("Shell Command", substring = true) and hasClickAction() and hasText(nativeString("Tool activity")).not()).performClick()
    composeRule.onNodeWithText("bearing-ready").assertIsDisplayed()
    capture("command-bearing-output")
    composeRule.onNode(hasText("Shell Command", substring = true) and hasClickAction() and hasText(nativeString("Tool activity")).not()).performClick()
    bearingGroup.performClick()
    reloadCachedHistory()
    val cachedBearing =
      composeRule.runOnIdle {
        model.chatMessages.value
          .first()
          .content
          .single()
          .toolActivity!!
      }
    assertEquals(JsonPrimitive("printf bearing-ready"), cachedBearing.arguments?.get("command"))
    assertEquals(null, cachedBearing.activity)
    assertTrue(!cachedBearing.activityPrepared)
    val cachedBearingGroup = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
    capture("command-bearing-offline")
    assertions.checkSucceeds { cachedBearingGroup.assert(hasText("Commands")) }
    cachedBearingGroup.assert(hasText("Ran commands").not())
    cachedBearingGroup.performClick()
    composeRule.onNode(hasText("Shell Command", substring = true) and hasClickAction() and hasText(nativeString("Tool activity")).not()).performClick()
    composeRule.onNodeWithText("bearing-ready").assertIsDisplayed()
    capture("command-bearing-offline-output")
    for ((kind, value, commandBearing) in listOf(
      Triple("number", "42", false),
      Triple("boolean", "false", false),
      Triple("string", "\"42\"", true),
    )) {
      val id = "typed-$kind"
      val call = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"shell_command","arguments":{"command":$value}}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject
      val meta = if (kind == "boolean") "" else ""","meta":"42""""
      val items = """[{"itemId":"tool:$id","toolCallId":"$id","name":"shell_command","kind":"tool","phase":"end","title":"Shell Command","status":"completed"$meta,"commandBearing":$commandBearing}]"""
      showToolResults(listOf(call, toolResult("$id-result", "shell_command", "Typed output retained.", false, toolCallId = id)), activity = Json.parseToJsonElement("""[{"messageId":"$id-start","items":$items},{"messageId":"$id-result","items":$items}]""").jsonArray)
      val prepared =
        composeRule.runOnIdle {
          model.chatMessages.value
            .first()
            .activity!!
            .single()
        }
      assertEquals(commandBearing, prepared.commandBearing)
      reloadCachedHistory()
      val restored =
        composeRule.runOnIdle {
          model.chatMessages.value
            .first()
            .content
            .single()
            .toolActivity!!
        }
      assertEquals(null, restored.activity)
      assertTrue(!restored.activityPrepared)
      assertions.checkSucceeds { assertEquals(if (commandBearing) JsonPrimitive("42") else null, restored.arguments?.get("command")) }
      val group = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())
      capture("$id-offline")
      assertions.checkSucceeds { group.assert(if (commandBearing) hasText("Commands") else hasText("Commands").not()) }
      group.performClick()
      composeRule.onNode(hasText("Shell Command", substring = true) and hasClickAction() and hasText(nativeString("Tool activity")).not()).performClick()
      composeRule.onNodeWithText("Typed output retained.").assertIsDisplayed()
      capture("$id-output")
    }
  }

  private fun reloadCachedHistory() {
    val messages = composeRule.runOnIdle { model.chatMessages.value.toList() }
    drainWithMainLooper {
      ReflectionHelpers.getField<AndroidClientDatabases>(runtime, "clientDatabases").transcriptCache().saveTranscript(AndroidScreenshotFixture.gatewayId, "main", SESSION, messages)
    }
    val expectedCalls = messages.flatMap { it.content }.mapNotNull { it.toolActivity?.toolCallId }
    val response = historyResponse
    historyResponse = null
    try {
      composeRule.runOnIdle { model.switchChatSession(OTHER_SESSION, "main") }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatSessionKey.value == OTHER_SESSION && !model.chatHistoryLoading.value } }
      composeRule.runOnIdle { model.switchChatSession(SESSION, "main") }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatSessionKey.value == SESSION && controller.messagesFromCache.value && !model.chatHistoryLoading.value && model.chatMessages.value
            .flatMap { it.content }
            .mapNotNull { it.toolActivity?.toolCallId } == expectedCalls
        }
      }
    } finally {
      historyResponse = response
    }
  }

  private fun showToolResults(
    results: List<JsonObject>,
    activity: JsonArray? = null,
    cursor: String? = null,
  ) {
    val history = Json.parseToJsonElement(HISTORY).jsonObject
    val expectedEntryIds =
      results.map {
        it
          .getValue("__openclaw")
          .jsonObject
          .getValue("id")
          .jsonPrimitive
          .content
      }
    historyResponse = JsonObject(history + ("messages" to JsonArray(results)) + activity?.let { mapOf("activity" to it) }.orEmpty() + cursor?.let { mapOf("deltaCursor" to JsonPrimitive(it)) }.orEmpty()).toString()
    composeRule.runOnIdle { model.refreshChat() }
    // History is published from IO, then bridged to the ViewModel on Main.
    val historyRefresh =
      object : IdlingResource {
        override val isIdleNow: Boolean
          get() = !model.chatHistoryLoading.value && model.chatMessages.value.map { it.entryId } == expectedEntryIds

        override fun getDiagnosticMessageIfBusy(): String =
          "Chat history loading=${model.chatHistoryLoading.value} " +
            "entries=${model.chatMessages.value.map { it.entryId }} expected=$expectedEntryIds"
      }
    composeRule.registerIdlingResource(historyRefresh)
    try {
      composeRule.waitForIdle()
    } finally {
      composeRule.unregisterIdlingResource(historyRefresh)
    }
    composeRule.runOnIdle {
      assertTrue("The tool history refresh must finish", !model.chatHistoryLoading.value)
      assertEquals(expectedEntryIds, model.chatMessages.value.map { it.entryId })
    }
  }

  private fun toolResult(
    id: String,
    name: String,
    output: String,
    isError: Boolean,
    toolCallId: String = id,
    runId: String? = null,
  ): JsonObject =
    buildJsonObject {
      put("role", "toolResult")
      put("toolCallId", toolCallId)
      put("toolName", name)
      put("content", output)
      put("isError", isError)
      put("timestamp", 1783555002500L)
      put(
        "__openclaw",
        buildJsonObject {
          put("id", id)
          runId?.let { put("runId", it) }
        },
      )
    }

  private fun capture(name: String) {
    val directory = System.getenv("OPENCLAW_CHAT_WORK_PROOF_DIR") ?: return
    val folder = File(directory)
    check(folder.isDirectory || folder.mkdirs())
    val image = composeRule.onRoot().captureToImage().asAndroidBitmap()
    assertTrue("Capture the whole ChatScreen, not an empty node", image.width > 0 && image.height > 0)
    File(folder, "$name.png").outputStream().use {
      assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
    }
  }

  private companion object {
    const val SESSION = "agent:main:dashboard:completed-work-proof"
    const val OTHER_SESSION = "agent:main:dashboard:completed-work-other"
    const val EARLIER = "I will check the dashboard."
    const val MIXED = "I am checking the build status."
    const val COMMAND = "printf dashboard-ready"
    const val OUTPUT = "dashboard-ready"
    const val REVISED_EARLIER = "I checked the dashboard configuration."
    const val REVISED_OUTPUT = "dashboard-rechecked"
    const val FINAL = "The dashboard is ready."
    const val FIRST_FINAL = "The first check is complete."
    const val SECOND_FINAL = "The second check is complete."
    val HIDDEN_TURNS_HISTORY =
      """
      {
        "sessionId":"completed-work-proof",
        "messages":[
          {"role":"toolResult","toolCallId":"hidden-1","toolName":"read","content":"First report","timestamp":1783555000000,"__openclaw":{"id":"hidden-work-1","turnBoundary":true}},
          {"role":"assistant","content":"$FIRST_FINAL","timestamp":1783555002000,"__openclaw":{"id":"hidden-final-1"}},
          {"role":"toolResult","toolCallId":"hidden-2","toolName":"read","content":"Second report","timestamp":1783555003000,"__openclaw":{"id":"hidden-work-2","turnBoundary":true}},
          {"role":"assistant","content":"$SECOND_FINAL","timestamp":1783555008000,"__openclaw":{"id":"hidden-final-2"}}
        ]
      }
      """.trimIndent()
    val HISTORY =
      """
      {
        "sessionId":"completed-work-proof",
        "sessionInfo":{"key":"$SESSION","sessionId":"completed-work-proof","displayName":"Dashboard check","ownerAgentId":"main","archived":false},
        "messages":[
          {"role":"user","content":"Check the dashboard status.","timestamp":1783555000000,"__openclaw":{"id":"work-user"}},
          {"role":"assistant","content":"$EARLIER","timestamp":1783555001000,"idempotencyKey":"work-earlier:assistant","__openclaw":{"id":"work-earlier"}},
          {
            "role":"assistant","timestamp":1783555002000,"__openclaw":{"id":"work-mixed"},
            "content":[
              {"type":"text","text":"$MIXED"},
              {"type":"toolCall","id":"check-dashboard","name":"exec","arguments":{"command":"$COMMAND"}}
            ]
          },
          {"role":"toolResult","toolCallId":"check-dashboard","toolName":"exec","content":"$OUTPUT","timestamp":1783555002500,"__openclaw":{"id":"work-result"}},
          {"role":"assistant","content":"$FINAL","timestamp":1783555004000,"__openclaw":{"id":"work-final"}}
        ]
      }
      """.trimIndent()
    val OTHER_HISTORY =
      Json.parseToJsonElement(HISTORY).jsonObject.let { history ->
        JsonObject(
          history +
            mapOf(
              "sessionId" to JsonPrimitive("completed-work-other"),
              "sessionInfo" to
                JsonObject(
                  history.getValue("sessionInfo").jsonObject +
                    mapOf("key" to JsonPrimitive(OTHER_SESSION), "sessionId" to JsonPrimitive("completed-work-other")),
                ),
            ),
        ).toString()
      }
  }
}
