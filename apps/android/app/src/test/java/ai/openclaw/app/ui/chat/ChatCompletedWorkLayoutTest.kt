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
import androidx.compose.ui.test.assertCountEquals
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
    resetLiveTools()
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
    for (name in listOf("exec", "tool_call")) {
      if (name != "exec") {
        composeRule.runOnIdle { inbox.value = GatewayExecApprovalInboxState(emptyList()) }
        resetLiveTools()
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
        val activity = """{"itemId":"tool:cmd","toolCallId":"cmd","name":"exec","kind":"tool","phase":"start","title":"Exec","status":"running","meta":"uptime","commandBearing":true}"""
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":$activity}""")
        inbox.value = GatewayExecApprovalInboxState(listOf(approval))
      }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatPendingToolCalls.value.size == 1 && model.execApprovalInbox.value == inbox.value } }
      composeRule.runOnIdle {
        val pending = model.chatPendingToolCalls.value.single()
        assertEquals(name, pending.name)
        assertEquals(Json.parseToJsonElement(arguments).jsonObject, pending.args)
        assertEquals("exec", pending.activity?.name)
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
    val group = toolGroup()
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
      resetLiveTools()
      val clear = index == 1
      val id = "wrapped-live-progress-$index"
      val inner = if (clear) """{"markdown":"","plan":[]}""" else """{"markdown":"Reading project files.","plan":[{"step":"Check files","status":"in_progress"}]}"""
      val outer = Json.parseToJsonElement("""{"id":"progress_card","args":$inner}""").jsonObject
      val output = if (clear) "Progress card cleared" else "Progress card updated (rev 9, 0/1 done)"
      showToolResults(
        listOf(toolResult(id, rawName, output, false)),
        activity = Json.parseToJsonElement("""[{"messageId":"$id","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed"}]}]""").jsonArray,
      )
      val receipt = toolGroup()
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
          composeRule.onNodeWithText(nativeString("Progress updated — \$completed/\$total · \$current", 0, 1, "Check files")).assertIsDisplayed().assert(hasClickAction().not())
          capture("live-wrapped-progress-output")
          receipt.performClick()
        }
      }
    }

    for ((id, historyName, arguments) in listOf(
      Triple("handoff-title", "mcp_openclaw_tool_call", """{"title":"Inspect saved report","input":"console.log('ready')"}"""),
      Triple("handoff-empty", "exec", """{"command":"printf ready"}"""),
    )) {
      resetLiveTools()
      val placeholder = if (id == "handoff-empty") listOf(toolCall(id, historyName, "{}")) else emptyList()
      showToolResults(placeholder + toolResult("$id-result", historyName, "ready", false, toolCallId = id))
      val outer = """{"id":"exec","args":$arguments}"""
      composeRule.runOnIdle {
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"mcp_openclaw_tool_call","toolCallId":"$id","args":$outer}}""")
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"result","name":"mcp_openclaw_tool_call","toolCallId":"$id","isError":false}}""")
      }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatToolActivities.value
            .singleOrNull()
            ?.let { it.toolCallId == id && it.isComplete } == true
        }
      }
      val handoff = toolGroup().assertIsDisplayed()
      if (handoff.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Collapsed")) handoff.performClick()
      val label = if (id == "handoff-title") "Inspect saved report" else "printf ready"
      capture("$id-expanded")
      assertions.checkSucceeds { composeRule.onNode(hasText(label) and hasClickAction()).assertIsDisplayed() }
      val row = composeRule.onNode((hasText(label) or hasText("Mcp Openclaw Tool Call") or hasText(nativeString("Script execution"))) and hasClickAction() and hasText(nativeString("Tool activity")).not())
      row.assertIsDisplayed().performClick()
      composeRule.onNodeWithText("ready").assertIsDisplayed()
      capture("$id-output")
    }

    for ((argument, value) in listOf("command" to "42", "cmd" to "false")) {
      resetLiveTools()
      showToolResults(emptyList())
      val id = "live-strict-$argument"
      val rawName = "mcp_openclaw_tool_call"
      val outer = Json.parseToJsonElement("""{"id":"exec","args":{"$argument":$value}}""").jsonObject
      composeRule.runOnIdle {
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"$rawName","toolCallId":"$id","args":$outer}}""")
      }
      composeRule.waitUntil {
        composeRule.runOnIdle {
          model.chatPendingToolCalls.value
            .singleOrNull()
            ?.toolCallId == id
        }
      }
      composeRule.runOnIdle {
        assertEquals(
          outer,
          model.chatPendingToolCalls.value
            .single()
            .args,
        )
      }
      val liveGroup = toolGroup().assertIsDisplayed()
      liveGroup.performClick()
      capture("live-$argument-primitive")
      assertions.checkSucceeds { composeRule.onNodeWithText(value).assertDoesNotExist() }
      assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Running a script")).assertIsDisplayed() }
      composeRule.runOnIdle {
        controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"result","name":"$rawName","toolCallId":"$id","isError":true}}""")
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
          outer,
          model.chatToolActivities.value
            .single()
            .args,
        )
      }
      showToolResults(listOf(toolCall(id, rawName, outer.toString()), toolResult("$id-result", rawName, "Live failure output retained.", true, toolCallId = id)))
      composeRule.runOnIdle {
        val tool =
          model.chatMessages.value
            .first()
            .content
            .single()
            .toolActivity!!
        assertEquals("exec", tool.name)
        assertEquals(null, tool.arguments)
      }
      capture("live-$argument-result-preview")
      assertions.checkSucceeds { composeRule.onNodeWithText(value).assertDoesNotExist() }
      assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Script execution")).assertIsDisplayed() }
      val outputRow = composeRule.onNode((hasText(value) or hasText(nativeString("Script execution"))) and hasClickAction())
      outputRow.performClick()
      composeRule.onNodeWithText("Live failure output retained.").assertIsDisplayed()
      capture("live-$argument-result-output")
    }
    resetLiveTools()
    showToolResults(emptyList())
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"retired-exec","args":{"command":"printf retained"}}}""")
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:retired-exec","toolCallId":"retired-exec","name":"exec","kind":"tool","phase":"start","title":"Exec","status":"running","meta":"print text, `printf retained`","commandBearing":true}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "retired-exec" && it.activity?.status == "running" } } }
    toolGroup().assert(hasText("Running commands"))
    val retainedMessages = composeRule.runOnIdle { model.chatMessages.value.toList() }
    composeRule.runOnIdle { controller.onDisconnected("Disconnected") }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.isEmpty() } }
    composeRule.runOnIdle { assertEquals(retainedMessages, model.chatMessages.value) }
    capture("retired-live-command")
    toolGroup().assert(hasText("Commands"))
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
    toolGroup().performClick()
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
      Triple("plan", """{"plan":[{"step":"Check files","status":"in_progress"}]}""", "Progress updated — 0/1 · Check files"),
      Triple("poll", """{"action":"poll","sessionId":"process-proof"}""", "Process finished with useful output."),
    )) {
      val id = "cached-$kind"
      val name = if (kind == "plan") "mcp__openclaw__dispatch_action" else "process"
      val args = if (kind == "plan") """{"id":"progress_card","args":$arguments}""" else arguments
      val output = if (kind == "plan") "Progress card updated" else label
      val call = toolCall(id, name, args)
      val result = toolResult("$id-result", name, output, false, toolCallId = id)
      val activity = preparedActivity("$id-start" to "[]", "$id-result" to "[]")
      showToolResults(listOf(call, result), activity)
      if (kind == "plan") {
        toolGroup().assert(hasText("Progress Card").not()).performClick()
        composeRule.onNodeWithText(label).assertIsDisplayed().assert(hasClickAction().not())
        toolGroup().performClick()
      }
      showToolResults(
        listOf(call, result, toolResult("$id-command", "exec", OUTPUT, false)),
        preparedActivity("$id-start" to "[]", "$id-result" to "[]", "$id-command" to """[{"itemId":"tool:$id-command","toolCallId":"$id-command","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","commandBearing":true}]"""),
      )
      toolGroup().assert(hasText("Ran commands"))
      val restored = reloadCachedHistory()
      assertTrue(restored.any { it.name == if (kind == "plan") "progress_card" else "process" })
      toolGroup().assert(hasText("Commands")).assert(hasText("Progress Card", substring = true).not()).assert(hasText("Process", substring = true).not())
      if (kind == "plan") {
        assertTrue(restored.any { it.arguments == Json.parseToJsonElement(arguments) })
        toolGroup().performClick()
        composeRule.onNodeWithText(label).assertIsDisplayed().assert(hasClickAction().not())
        toolGroup().performClick()
      } else {
        assertEquals(null, restored.first { it.name == "process" }.arguments)
        inspectOutput("Process", output)
      }
    }
    for ((kind, args) in listOf("unknown" to null, "live-note" to """{"markdown":"Retained live note."}""", "live-clear" to "{}")) {
      resetLiveTools()
      val id = "finished-$kind"
      val prompt = Json.parseToJsonElement("""{"role":"user","content":"Check the completed task.","timestamp":1783555001000,"__openclaw":{"id":"$id-user","runId":"$id"}}""").jsonObject
      val output = if (kind == "live-clear") "Progress card cleared" else "Progress card updated"
      val result = toolResult("$id-result", "progress_card", output, false, toolCallId = id, runId = id)
      val answer = Json.parseToJsonElement("""{"role":"assistant","content":"Final answer retained.","phase":"final_answer","timestamp":1783555003000,"__openclaw":{"id":"$id-final","runId":"$id"}}""").jsonObject
      showToolResults(listOf(prompt, result, answer), preparedActivity("$id-result" to "[]"))
      if (args != null) {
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
            Json.parseToJsonElement(args),
            model.chatToolActivities.value
              .single()
              .args,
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
      composeRule.onNode(hasText(nativeString("Worked for \$duration", "2s")) and hasClickAction()).assertDoesNotExist()
      composeRule.onNodeWithText("Final answer retained.").assertIsDisplayed()
      if (kind == "live-clear") {
        composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
      } else {
        toolGroup().performClick()
        composeRule.onNodeWithText(nativeString(if (kind == "unknown") "Progress update" else "Progress note updated")).assertIsDisplayed().assert(hasClickAction().not())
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
    val direct = toolGroup()
    direct.assertIsDisplayed().assert(hasText("Ran commands"))
    direct.performClick()
    composeRule.onNode(hasText(COMMAND) and hasClickAction()).performClick()
    composeRule.onNodeWithText(OUTPUT).assertIsDisplayed()
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    capture("tool-only-command-output")
    val detailCases =
      listOf(
        Triple("terminal-read", """{"messages":[{"role":"assistant","content":[{"type":"toolCall","id":"terminal-read","name":"terminal","arguments":{"action":"read","sessionId":"example-terminal"}}],"timestamp":1783555002000,"__openclaw":{"id":"terminal-read-start"}},{"role":"toolResult","toolCallId":"terminal-read","toolName":"terminal","content":"Retained terminal buffer.","isError":false,"timestamp":1783555002500,"__openclaw":{"id":"terminal-read-result"}}],"activity":[{"messageId":"terminal-read-start","items":[{"itemId":"tool:terminal-read","toolCallId":"terminal-read","name":"terminal","kind":"tool","phase":"end","title":"Terminal","status":"completed","meta":"action read, session id example-terminal","commandBearing":false}]},{"messageId":"terminal-read-result","items":[{"itemId":"tool:terminal-read","toolCallId":"terminal-read","name":"terminal","kind":"tool","phase":"end","title":"Terminal","status":"completed","meta":"action read, session id example-terminal","commandBearing":false}]}]}""", "Terminal"),
        Triple("titled-script", """{"messages":[{"role":"assistant","content":[{"type":"toolCall","id":"titled-script","name":"exec","arguments":{"title":"Inspect saved report","description":"Check the saved report","input":"console.log(\"report-ready\")"}}],"timestamp":1783555002000,"__openclaw":{"id":"titled-script-start"}},{"role":"toolResult","toolCallId":"titled-script","toolName":"exec","content":"report-ready","isError":false,"timestamp":1783555002500,"__openclaw":{"id":"titled-script-result"}}],"activity":[{"messageId":"titled-script-start","items":[{"itemId":"tool:titled-script","toolCallId":"titled-script","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","meta":"Inspect saved report","commandBearing":true}]},{"messageId":"titled-script-result","items":[{"itemId":"tool:titled-script","toolCallId":"titled-script","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","meta":"Inspect saved report","commandBearing":true}]}]}""", "Inspect saved report"),
        Triple("actual-command", """{"messages":[{"role":"assistant","content":[{"type":"toolCall","id":"actual-command","name":"exec","arguments":{"title":"Inspect saved report","command":"/bin/sh -lc '\nprintf command-ready\nprintf tail-ready'"}}],"timestamp":1783555002000,"__openclaw":{"id":"actual-command-start"}},{"role":"toolResult","toolCallId":"actual-command","toolName":"exec","content":"command-ready","isError":false,"timestamp":1783555002500,"__openclaw":{"id":"actual-command-result"}}],"activity":[{"messageId":"actual-command-start","items":[{"itemId":"tool:actual-command","toolCallId":"actual-command","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","meta":"Inspect saved report","commandBearing":true}]},{"messageId":"actual-command-result","items":[{"itemId":"tool:actual-command","toolCallId":"actual-command","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","meta":"Inspect saved report","commandBearing":true}]}]}""", "printf command-ready"),
      )
    val importedDetails =
      listOf(detailCases[1] to "mcp__openclaw__exec", detailCases[2] to "mcp_openclaw_exec").map { (original, name) ->
        val (id, payload, label) = original
        Triple(
          "imported-$id",
          payload.replaceFirst("\"name\":\"exec\"", "\"name\":\"$name\"").replace("\"toolName\":\"exec\"", "\"toolName\":\"$name\"").replace(id, "imported-$id"),
          label,
        )
      }
    for ((id, payload, label) in detailCases + importedDetails) {
      val isTitled = id.endsWith("titled-script")
      val isCommand = id.endsWith("actual-command")
      val record = Json.parseToJsonElement(payload).jsonObject
      showToolResults(record.getValue("messages").jsonArray.map { it.jsonObject }, record.getValue("activity").jsonArray)
      if (id.startsWith("imported-")) {
        composeRule.runOnIdle {
          val retained =
            checkNotNull(
              model.chatMessages.value
                .first()
                .content
                .single()
                .toolActivity,
            )
          assertEquals(if (isTitled) "mcp__openclaw__exec" else "mcp_openclaw_exec", retained.name)
          assertEquals(id, retained.toolCallId)
          assertEquals(
            "Inspect saved report",
            retained.arguments
              ?.get("title")
              ?.jsonPrimitive
              ?.content,
          )
        }
      }
      val details = toolGroup()
      if (details.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Expanded")) details.performClick()
      details.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      capture("detail-$id-collapsed")
      assertions.checkSucceeds { details.assert(hasText(if (id == "terminal-read") "Terminal" else "Ran commands")) }
      details.performClick()
      capture("detail-$id-expanded")
      assertions.checkSucceeds { composeRule.onNode(hasText(label) and hasClickAction() and hasText(nativeString("Tool activity")).not()).assertIsDisplayed() }
      if (!isCommand) assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("\$"), useUnmergedTree = true).assertDoesNotExist() }
      val row = composeRule.onNode((hasText(label) or hasText("Mcp Openclaw Exec", substring = true) or hasText("Check the saved report") or hasText(nativeString("$"))) and hasClickAction() and hasText(nativeString("Tool activity")).not())
      row.performClick()
      val output =
        if (id == "terminal-read") {
          "Retained terminal buffer."
        } else if (isTitled) {
          "report-ready"
        } else {
          "command-ready"
        }
      composeRule.onNodeWithText(output).assertIsDisplayed()
      capture("detail-$id-output")
      if (isCommand) assertions.checkSucceeds { composeRule.onNodeWithText("\nprintf command-ready\nprintf tail-ready").assertIsDisplayed() }
      if (isTitled) assertions.checkSucceeds { composeRule.onNodeWithText("description: Check the saved report").assertIsDisplayed() }
      if (!isCommand) assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("\$"), useUnmergedTree = true).assertDoesNotExist() }
      if (isTitled) {
        val restored = reloadCachedHistory()
        assertions.checkSucceeds {
          assertEquals(
            "Inspect saved report",
            restored
              .first()
              .arguments
              ?.get("title")
              ?.jsonPrimitive
              ?.content,
          )
        }
        val cachedDetails = toolGroup()
        if (cachedDetails.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Collapsed")) cachedDetails.performClick()
        assertions.checkSucceeds { composeRule.onNode(hasText(label) and hasClickAction() and hasText(nativeString("Tool activity")).not()).assertIsDisplayed() }
        val cachedRow = composeRule.onNode((hasText(label) or hasText("Mcp Openclaw Exec", substring = true) or hasText("Check the saved report") or hasText(nativeString("$"))) and hasClickAction() and hasText(nativeString("Tool activity")).not())
        if (cachedRow.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Collapsed")) cachedRow.performClick()
        composeRule.onNodeWithText(output).assertIsDisplayed()
        capture(if (id.startsWith("imported-")) "detail-$id-offline-output" else "detail-title-offline-output")
      }
    }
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

    val call = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"unresolved-command","name":"exec","arguments":{"command":"printf outcome-check"}}],"timestamp":1783555002000,"__openclaw":{"id":"unresolved-command-start","runId":"outcome-run"}}""").jsonObject
    val answer = Json.parseToJsonElement("""{"role":"assistant","content":"The check is complete.","phase":"final_answer","timestamp":1783555004000,"__openclaw":{"id":"unresolved-command-answer","runId":"outcome-run"}}""").jsonObject
    val unpaired = Json.parseToJsonElement("""[{"messageId":"unresolved-command-start","items":[{"itemId":"tool:unresolved-command","toolCallId":"unresolved-command","name":"exec","kind":"tool","phase":"end","title":"Exec","meta":"print text, `printf outcome-check`","commandBearing":true,"unpairedCall":true}]}]""").jsonArray
    showToolResults(listOf(call, answer), unpaired)
    val direct = toolGroup().assertIsDisplayed()
    capture("unpaired-neutral-collapsed")
    assertions.checkSucceeds { direct.assert(hasText("Commands")) }
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Outcome unknown"), substring = true).assertDoesNotExist() }
    direct.performClick()
    composeRule.onNode(hasText("printf outcome-check") and hasClickAction()).performClick()
    capture("unpaired-neutral-output")
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Outcome unknown"), substring = true).assertDoesNotExist() }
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
    toolGroup().performClick()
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
    for ((index, activity) in listOf(
      1 to """[{"messageId":"delta-search-1-result","items":[{"itemId":"tool:delta-search-1","toolCallId":"delta-search-1","name":"tool_call","kind":"tool","phase":"end","title":"Tool Call","summary":"Outcome unknown","commandBearing":false}]}]""",
      3 to """[{"messageId":"delta-search-3-result","items":[{"itemId":"tool:delta-search-3","toolCallId":"delta-search-3","name":"Tool","kind":"tool","phase":"end","title":"Tool","status":"completed","commandBearing":false}]}]""",
      4 to """[{"messageId":"delta-search-4-result","items":[{"itemId":"tool:delta-search-4","toolCallId":"delta-search-4","name":"dispatch_action","kind":"tool","phase":"end","title":"Tool Call","status":"completed","commandBearing":false}]}]""",
    )) {
      val id = "delta-search-$index"
      val dispatcher = if (index == 4) "mcp__openclaw__dispatch_action" else "tool_call"
      val call = toolCall(id, dispatcher, """{"id":"web_search","args":{"query":"Android build notes"}}""")
      showToolResults(listOf(call), cursor = "$id-before")
      val earlier = composeRule.runOnIdle { model.chatMessages.value.single() }
      val result = JsonObject(toolResult("$id-result", dispatcher, "Search result retained.", false, toolCallId = id).filterKeys { (index != 1 || it != "isError") && (index != 3 || it != "toolName") })
      historyResponse = """{"kind":"delta","messages":[{"sessionKey":"$SESSION","agentId":"main","message":$result}],"deltaCursor":"$id-after","sessionInfo":{"sessionId":"completed-work-proof"},"activity":$activity}"""
      composeRule.runOnIdle { model.refreshChat() }
      composeRule.waitUntil {
        composeRule.runOnIdle { !model.chatHistoryLoading.value && model.chatMessages.value.map { it.entryId } == listOf("$id-start", "$id-result") }
      }
      composeRule.runOnIdle {
        val messages = model.chatMessages.value
        assertEquals(earlier.id, messages.first().id)
        assertions.checkSucceeds {
          assertEquals(
            "web_search",
            messages
              .first()
              .content
              .single()
              .toolActivity
              ?.name,
          )
        }
        val preparedName =
          when (index) {
            3 -> "Tool"
            4 -> "dispatch_action"
            else -> "tool_call"
          }
        assertEquals(
          preparedName,
          messages
            .last()
            .activity
            ?.single()
            ?.name,
        )
      }
      capture("result-only-delta-$index-collapsed")
      val group = toolGroup()
      assertions.checkSucceeds { group.assert(hasText(if (index == 1) "Outcome unknown" else "Searched")) }
      inspectOutput("Web Search", "Search result retained.", "result-only-delta-$index-output")
      if (index == 4) {
        reloadCachedHistory()
        capture("result-only-delta-$index-offline")
        assertions.checkSucceeds { toolGroup().assert(hasText("Searches")) }
        inspectOutput("Web Search", "Search result retained.", "result-only-delta-$index-offline-output")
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
      val group = toolGroup()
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
        inspectOutput(nativeString("Failed"), expected, "failed-wrapped-progress-offline-output")
      }
    }
    for ((index, name) in listOf("mcp__openclaw__progress_card", "mcp_openclaw_progress_card").withIndex()) {
      val id = "direct-progress-$index"
      val items = """[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","status":"completed","commandBearing":false}]"""
      showToolResults(listOf(toolCall(id, name, """{"markdown":"Checking files"}"""), toolResult("$id-result", name, "Progress card updated (rev 1, 0/0 done)", false, toolCallId = id)), preparedActivity("$id-start" to items, "$id-result" to items))
      val group = toolGroup().assertIsDisplayed()
      group.performClick()
      capture("direct-prefix-$index-receipt")
      assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Progress note updated")).assertIsDisplayed().assert(hasClickAction().not()) }
      group.performClick()
    }
    for (name in listOf("update_plan", "progress_card")) {
      showToolResults(listOf(toolResult("empty-orphan-$name", name, " \n\t", isError = false)))
      composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    }
    val resultOnlyCases =
      listOf(
        Triple("update_plan", "Update Plan", "Plan updated"),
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
        val group = toolGroup()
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
    showToolResults(
      listOf(Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"provisional-progress","name":"progress_card","arguments":{}}],"timestamp":1783555002000,"__openclaw":{"id":"provisional-progress-start"}}""").jsonObject),
      activity = Json.parseToJsonElement("""[{"messageId":"provisional-progress-start","items":[{"itemId":"tool:provisional-progress","toolCallId":"provisional-progress","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","commandBearing":false,"unpairedCall":true}]}]""").jsonArray,
    )
    capture("provisional-progress-collapsed")
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist() }
    if (composeRule.onAllNodes(hasText(nativeString("Tool activity")) and hasClickAction()).fetchSemanticsNodes().isNotEmpty()) {
      toolGroup().performClick()
      capture("provisional-progress-empty-expanded")
      composeRule.onNodeWithText(nativeString("Progress cleared")).assertDoesNotExist()
      toolGroup().performClick()
    }
    val historyCall =
      Json
        .parseToJsonElement(
          """{"role":"assistant","content":[{"type":"toolCall","id":"history-exec","name":"exec","arguments":{"command":"printf history-ready"}}],"timestamp":1783555002000,"__openclaw":{"id":"history-start","runId":"history-run"}}""",
        ).jsonObject
    showToolResults(listOf(historyCall), activity = Json.parseToJsonElement("""[{"messageId":"history-start","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"end","title":"Exec","meta":"print text, `printf history-ready`","commandBearing":true,"unpairedCall":true}]}]""").jsonArray)
    capture("history-provisional")
    assertions.checkSucceeds { toolGroup().assert(hasText("Commands")) }
    val terminalUnknown = Json.parseToJsonElement("""{"role":"toolResult","toolCallId":"history-exec","toolName":"exec","content":"history-ready","isError":false,"details":{"status":"completed","exitCode":143,"persistedDetailsTruncated":true,"originalDetailKeys":["exitReason"]},"timestamp":1783555002500,"__openclaw":{"id":"history-unknown","runId":"history-run"}}""").jsonObject
    showToolResults(listOf(historyCall, terminalUnknown), activity = Json.parseToJsonElement("""[{"messageId":"history-start","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown","meta":"print text, `printf history-ready`","commandBearing":true}]},{"messageId":"history-unknown","items":[{"itemId":"tool:history-exec","toolCallId":"history-exec","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown","meta":"print text, `printf history-ready`","commandBearing":true}]}]""").jsonArray)
    val unknownGroup = toolGroup()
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
    val historyGroup = toolGroup()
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
    val prefix = "unknown-true"
    showToolResults(
      listOf(
        toolResult("$prefix-completed", "exec", "Command succeeded.", isError = false),
        toolResult("$prefix-result", "exec", "Retained uncertain output.", isError = true),
      ),
      activity =
        Json
          .parseToJsonElement(
            """[{"messageId":"$prefix-completed","items":[{"itemId":"tool:done","toolCallId":"$prefix-completed","kind":"tool","phase":"end","title":"Run command","status":"completed"}]},{"messageId":"$prefix-result","items":[{"itemId":"tool:unknown","toolCallId":"$prefix-result","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown"}]}]""",
          ).jsonArray,
    )
    capture("prepared-unknown-true")
    toolGroup().assert(hasText("Ran commands, Outcome unknown"))
    composeRule.onNodeWithText(nativeString("Tool error"), useUnmergedTree = true).assertDoesNotExist()
    showToolResults(
      listOf(
        toolResult("$prefix-live-completed", "exec", "Command succeeded.", false),
        toolResult("$prefix-live-result", "exec", "Retained uncertain output.", true),
      ),
      activity = Json.parseToJsonElement("""[{"messageId":"$prefix-live-completed","items":[{"itemId":"tool:done","toolCallId":"$prefix-live-completed","kind":"tool","phase":"end","title":"Exec","status":"completed"}]}]""").jsonArray,
    )
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:$prefix-live-result","toolCallId":"$prefix-live-result","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "$prefix-live-result" && it.activity?.phase == "end" } } }
    capture("prepared-unknown-live-true")
    toolGroup().assert(hasText("Ran commands, Outcome unknown"))
    composeRule.onNodeWithText(nativeString("Tool error"), useUnmergedTree = true).assertDoesNotExist()
    resetLiveTools()
    showToolResults(
      listOf(toolResult("quiet-poll", "process", "Process finished with useful output.", isError = false)),
      activity = Json.parseToJsonElement("""[{"messageId":"quiet-poll","items":[]}]""").jsonArray,
    )
    val quiet = toolGroup()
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
    resetLiveTools()
    showToolResults(listOf(toolResult("visibility", "read", "Retained visible output", false)))
    for (hidden in listOf(true, false, true)) {
      composeRule.runOnIdle { controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:visibility","toolCallId":"visibility","name":"read","kind":"tool","phase":"update","title":"Read project","status":"running","hideFromChannelProgress":$hidden}}""") }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "visibility" && it.activity?.hideFromChannelProgress == hidden } } }
      toolGroup().assertIsDisplayed().assert(if (hidden) hasText("File reads").not() else hasText("File reads"))
      composeRule.onNodeWithText("Reading files").assertDoesNotExist()
    }
    resetLiveTools()
    showToolResults(
      listOf(toolResult("hidden-command", "exec", " \n\t", isError = false)),
      activity = Json.parseToJsonElement("""[{"messageId":"hidden-command","items":[]}]""").jsonArray,
    )
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    for (name in listOf("progress_card", "mcp__openclaw__dispatch_action")) {
      val id = "known-clear-$name"
      val args = if (name == "progress_card") "{}" else """{"id":"progress_card","args":{}}"""
      showToolResults(listOf(toolCall(id, name, args), toolResult("$id-result", name, "Progress card cleared", false, toolCallId = id)), preparedActivity("$id-start" to "[]", "$id-result" to "[]"))
      composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
      val restored = reloadCachedHistory()
      assertEquals(JsonObject(emptyMap()), restored.first().arguments)
      composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    }
    val bearingCall = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"bearing-shell","name":"shell_command","arguments":{"command":"printf bearing-ready"}}],"timestamp":1783555002000,"__openclaw":{"id":"bearing-start"}}""").jsonObject
    val bearingResult = Json.parseToJsonElement("""{"role":"toolResult","toolCallId":"bearing-shell","toolName":"shell_command","content":"bearing-ready","isError":false,"timestamp":1783555002500,"__openclaw":{"id":"bearing-result"}}""").jsonObject
    showToolResults(listOf(bearingCall, bearingResult), activity = Json.parseToJsonElement("""[{"messageId":"bearing-start","items":[{"itemId":"tool:bearing-shell","toolCallId":"bearing-shell","name":"shell_command","kind":"tool","phase":"end","title":"Shell Command","status":"completed","meta":"printf bearing-ready","commandBearing":true}]},{"messageId":"bearing-result","items":[{"itemId":"tool:bearing-shell","toolCallId":"bearing-shell","name":"shell_command","kind":"tool","phase":"end","title":"Shell Command","status":"completed","meta":"printf bearing-ready","commandBearing":true}]}]""").jsonArray)
    val bearingGroup = toolGroup()
    capture("command-bearing-completed")
    assertions.checkSucceeds { bearingGroup.assert(hasText("Ran commands")) }
    inspectOutput("Shell Command", "bearing-ready", "command-bearing-output")
    val cachedBearing = reloadCachedHistory().first()
    assertEquals(JsonPrimitive("printf bearing-ready"), cachedBearing.arguments?.get("command"))
    val cachedBearingGroup = toolGroup()
    capture("command-bearing-offline")
    assertions.checkSucceeds { cachedBearingGroup.assert(hasText("Commands")) }
    cachedBearingGroup.assert(hasText("Ran commands").not())
    inspectOutput("Shell Command", "bearing-ready", "command-bearing-offline-output")
    for ((key, value) in listOf("command" to "42", "cmd" to "false")) {
      val id = "strict-$key"
      val meta = if (key == "command") ""","meta":"42"""" else ""
      val items = """[{"itemId":"tool:$id","toolCallId":"$id","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed"$meta,"commandBearing":true}]"""
      showToolResults(listOf(toolCall(id, "exec", """{"$key":$value}"""), toolResult("$id-result", "exec", "Typed output retained.", false, toolCallId = id)), preparedActivity("$id-start" to items, "$id-result" to items))
      val restored = reloadCachedHistory().first()
      assertions.checkSucceeds { assertEquals(null, restored.arguments?.get(key)) }
      assertions.checkSucceeds { assertEquals(null, restored.detail) }
      val group = toolGroup().assertIsDisplayed().assert(hasText("Commands"))
      group.performClick()
      capture("strict-$key-offline-preview")
      assertions.checkSucceeds { composeRule.onNode(hasText(value) and hasClickAction()).assertDoesNotExist() }
      assertions.checkSucceeds { composeRule.onNode(hasText(nativeString("Script execution")) and hasClickAction()).assertIsDisplayed() }
      val row = composeRule.onNode((hasText(nativeString("Script execution")) or hasText(value)) and hasClickAction())
      row.assertIsDisplayed().performClick()
      composeRule.onNodeWithText("Typed output retained.").assertIsDisplayed()
      capture("strict-$key-offline-output")
      row.performClick()
      group.performClick()
    }
    resetLiveTools()
    val clears =
      (0 until 20).flatMap { index ->
        val id = "detail-clear-$index"
        listOf(toolCall(id, "progress_card", "{}"), toolResult("$id-result", "progress_card", "Progress card cleared", false, toolCallId = id))
      }
    showToolResults(clears + listOf(toolCall("after-clears", "exec", """{"command":"printf visible-after-clears"}"""), toolResult("after-clears-result", "exec", "visible-after-clears", false, toolCallId = "after-clears")))
    val detailsGroup = toolGroup().assertIsDisplayed()
    detailsGroup.performClick()
    capture("expanded-clears-limit")
    assertions.checkSucceeds { composeRule.onAllNodes(hasText(nativeString("Progress cleared")), useUnmergedTree = true).assertCountEquals(0) }
    assertions.checkSucceeds { composeRule.onNode(hasText("Show all", substring = true)).assertDoesNotExist() }
    val commandRow = composeRule.onNode(hasText("printf visible-after-clears") and hasClickAction())
    assertions.checkSucceeds { commandRow.assertIsDisplayed() }
    if (composeRule.onAllNodes(hasText("printf visible-after-clears") and hasClickAction()).fetchSemanticsNodes().isNotEmpty()) {
      commandRow.performClick()
      composeRule.onNodeWithText("visible-after-clears").assertIsDisplayed()
      capture("expanded-clears-output")
      commandRow.performClick()
    }
    detailsGroup.performClick()
  }

  private fun resetLiveTools() {
    for (session in listOf(OTHER_SESSION, SESSION)) {
      composeRule.runOnIdle { model.switchChatSession(session, "main") }
      composeRule.waitUntil { composeRule.runOnIdle { model.chatSessionKey.value == session && !model.chatHistoryLoading.value && model.chatToolActivities.value.isEmpty() } }
    }
  }

  private fun toolGroup() = composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction())

  private fun inspectOutput(
    label: String,
    output: String,
    captureName: String? = null,
  ) {
    val group = toolGroup().assertIsDisplayed()
    group.performClick()
    val row = composeRule.onNode(hasText(label, substring = true) and hasClickAction() and hasText(nativeString("Tool activity")).not())
    row.assertIsDisplayed().performClick()
    composeRule.onNodeWithText(output).assertIsDisplayed()
    captureName?.let(::capture)
    row.performClick()
    group.performClick()
  }

  private fun toolCall(
    id: String,
    name: String,
    arguments: String,
  ): JsonObject = Json.parseToJsonElement("""{"role":"assistant","content":[{"type":"toolCall","id":"$id","name":"$name","arguments":$arguments}],"timestamp":1783555002000,"__openclaw":{"id":"$id-start"}}""").jsonObject

  private fun preparedActivity(vararg messages: Pair<String, String>): JsonArray =
    JsonArray(
      messages.map { (id, items) ->
        buildJsonObject {
          put("messageId", id)
          put("items", Json.parseToJsonElement(items))
        }
      },
    )

  private fun reloadCachedHistory(): List<ai.openclaw.app.chat.ChatToolActivity> {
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
    val cached = composeRule.runOnIdle { model.chatMessages.value.toList() }
    assertEquals(messages.map { it.role to it.timestampMs }, cached.map { it.role to it.timestampMs })
    assertTrue(cached.all { it.entryId == null && it.activity == null })
    val tools = cached.flatMap { it.content }.mapNotNull { it.toolActivity }
    assertTrue(tools.isNotEmpty() && tools.all { it.activity == null && !it.activityPrepared })
    return tools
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
