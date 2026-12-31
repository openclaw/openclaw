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
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.ChatTranscriptCache
import ai.openclaw.app.chat.GatewayCacheDatabase
import ai.openclaw.app.chat.RoomChatTranscriptCache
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

  @Volatile private var historyResponse = HISTORY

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
            ?.content == SESSION -> historyResponse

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
              offlineNotice = ChatOfflineNoticeKind.None,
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
    showToolResults(emptyList())
    val inbox = ReflectionHelpers.getField<MutableStateFlow<GatewayExecApprovalInboxState>>(runtime, "mutableExecApprovalInbox")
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
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"cmd","args":{"command":"uptime"}}}""")
      inbox.value = GatewayExecApprovalInboxState(listOf(approval))
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatPendingToolCalls.value.size == 1 && model.execApprovalInbox.value == inbox.value } }
    val once = composeRule.onNodeWithText(nativeString("Allow once"))
    val always = composeRule.onNodeWithText(nativeString("Always allow"))
    once.assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Expires in ", substring = true).assertIsDisplayed()
    composeRule.onNodeWithText(nativeString("Deny")).assertIsDisplayed()
    always.assertDoesNotExist()
    composeRule.onNodeWithText(nativeString("OpenClaw is working"), useUnmergedTree = true).assertDoesNotExist()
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
  }

  @Test
  fun liveToolActivityStartsCollapsed() {
    val script = toolCall("confirmed-script", "exec", """{"input":"1 + 1"}""")
    val unpaired = """[{"itemId":"tool:confirmed-script","toolCallId":"confirmed-script","name":"exec","kind":"tool","phase":"end","title":"Exec","unpairedCall":true}]"""
    showToolResults(listOf(script), preparedActivity("confirmed-script-start" to unpaired), cursor = "script-before")
    val confirmed = toolGroup().assert(hasText("Commands"))
    confirmed.performClick()
    capture("history-script-input")
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Script execution")).assertIsDisplayed() }
    val missing = JsonObject(toolResult("confirmed-script-missing", "exec", "aborted", true, toolCallId = "confirmed-script") + ("details" to Json.parseToJsonElement("""{"openclawSyntheticMissingToolResult":true,"reason":"missing_tool_result"}""")))
    historyResponse = """{"kind":"delta","messages":[{"sessionKey":"$SESSION","agentId":"main","message":$missing}],"deltaCursor":"script-after","sessionInfo":{"sessionId":"completed-work-proof"},"activity":[{"messageId":"confirmed-script-start","items":$unpaired},{"messageId":"confirmed-script-missing","items":$unpaired}]}"""
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil { composeRule.runOnIdle { !model.chatHistoryLoading.value && model.chatMessages.value.map { it.entryId } == listOf("confirmed-script-start", "confirmed-script-missing") } }
    val stored = model.chatMessages.value.toList()
    assertEquals(
      true,
      stored
        .last()
        .activity
        ?.single()
        ?.unpairedCall,
    )
    assertEquals(
      true,
      stored
        .last()
        .content
        .single()
        .toolActivity
        ?.isError,
    )
    assertEquals(
      "aborted",
      stored
        .last()
        .content
        .single()
        .toolActivity
        ?.result,
    )
    confirmed.assert(hasText("Commands"))
    composeRule.onNode(hasText(nativeString("Script execution")) and hasClickAction()).performClick()
    composeRule.onNodeWithText("aborted").assertIsDisplayed()
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:confirmed-script","kind":"tool","phase":"end","title":"Exec","toolCallId":"confirmed-script","name":"exec","summary":"Outcome unknown"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "confirmed-script" && it.activity?.summary == "Outcome unknown" } } }
    assertions.checkSucceeds { confirmed.assert(hasText("Outcome unknown")) }
    assertEquals(stored, model.chatMessages.value)
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"tool","data":{"phase":"start","name":"exec","toolCallId":"confirmed-script","args":{"input":"1 + 1"}}}""")
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:confirmed-script","kind":"tool","phase":"end","title":"Exec","toolCallId":"confirmed-script","name":"exec","status":"completed"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == "confirmed-script" && it.activity?.status == "completed" } } }
    capture("explicit-live-completion")
    assertions.checkSucceeds { confirmed.assert(hasText("Ran commands")) }
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Ran a script")).assertIsDisplayed() }
    assertions.checkSucceeds { composeRule.onNode(hasText(nativeString("Ran a script")) and hasClickAction()).assertDoesNotExist() }
    assertions.checkSucceeds { composeRule.onNodeWithText("aborted").assertDoesNotExist() }
    assertEquals(stored, model.chatMessages.value)
    val unmarked = JsonObject(missing - "details")
    historyResponse = """{"kind":"delta","messages":[{"sessionKey":"$SESSION","agentId":"main","message":$unmarked}],"deltaCursor":"script-unmarked","sessionInfo":{"sessionId":"completed-work-proof"},"activity":[{"messageId":"confirmed-script-start","items":$unpaired},{"messageId":"confirmed-script-missing","items":$unpaired}]}"""
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil {
      composeRule.runOnIdle {
        !model.chatHistoryLoading.value &&
          model.chatMessages.value
            .last()
            .content
            .single()
            .toolActivity
            ?.isSyntheticMissingResult == false
      }
    }
    assertions.checkSucceeds { confirmed.assert(hasText("Commands")) }
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Ran a script")).assertDoesNotExist() }
    assertions.checkSucceeds { composeRule.onNode(hasText(nativeString("Script execution")) and hasClickAction()).assertExists() }
    assertions.checkSucceeds { composeRule.onNodeWithText("aborted").assertIsDisplayed() }
    resetLiveTools()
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
    val source =
      Json
        .parseToJsonElement(HISTORY)
        .jsonObject
        .getValue("messages")
        .jsonArray
    val commandCall = source[2].jsonObject.let { JsonObject(it + ("content" to JsonArray(it.getValue("content").jsonArray.filter { part -> part.jsonObject["type"]?.jsonPrimitive?.content == "toolCall" }))) }
    showToolResults(listOf(source[0].jsonObject, commandCall, source[3].jsonObject, source[4].jsonObject), activity = Json.parseToJsonElement("""[{"messageId":"work-result","items":[{"itemId":"tool:check-dashboard","toolCallId":"check-dashboard","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","commandBearing":true}]}]""").jsonArray)
    val toolOnlyWorked = composeRule.onNode(hasText(nativeString("Worked for \$duration", "4s")) and hasClickAction())
    toolOnlyWorked.assertDoesNotExist()
    val direct = toolGroup()
    direct.assertIsDisplayed().assert(hasText("Ran commands"))
    composeRule.onNodeWithText(nativeString("Tool details")).assertDoesNotExist()
    if (direct.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Collapsed")) direct.performClick()
    direct.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Expanded")))
    composeRule.onNode(hasText(COMMAND) and hasClickAction()).performClick()
    composeRule.onNodeWithText(OUTPUT).assertIsDisplayed()
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    val boundedTitle = "a".repeat(119)
    val detailCases =
      listOf(
        Triple("terminal", """{"action":"read","sessionId":"example-terminal"}""", "Terminal"),
        Triple("mcp__openclaw__exec", """{"title":"Inspect saved report","description":"Check the saved report","input":"console.log('report-ready')"}""", "Inspect saved report"),
        Triple("mcp_openclaw_exec", """{"title":"Inspect saved report","command":"/bin/sh -lc '\nprintf command-ready\nprintf tail-ready'"}""", "printf command-ready"),
        Triple("exec", null, nativeString("Execution details")),
        Triple("exec", """{"title":"$boundedTitle\uD83D\uDE00","code":"console.log('unicode-ready')"}""", boundedTitle),
      )
    for ((index, case) in detailCases.withIndex()) {
      val (name, arguments, label) = case
      val id = "detail-$index"
      val isCommand = index == 2
      val items = """[{"itemId":"tool:$id","toolCallId":"$id","name":"${if (index == 0) "terminal" else "exec"}","kind":"tool","phase":"end","title":"${if (index == 0) "Terminal" else "Exec"}","status":"completed","commandBearing":${index != 0}}]"""
      val output = if (arguments == null) "ready" else "Retained report output."
      val history = listOfNotNull(arguments?.let { toolCall(id, name, it) }, toolResult("$id-result", name, output, false, toolCallId = id))
      val activity = if (arguments == null) preparedActivity("$id-result" to items) else preparedActivity("$id-start" to items, "$id-result" to items)
      showToolResults(history, activity)
      val details = toolGroup().assert(hasText(if (index == 0) "Terminal" else "Ran commands"))
      if (details.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Expanded")) details.performClick()
      details.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      details.performClick()
      val row = composeRule.onNode(hasClickAction() and hasText(nativeString("Tool activity")).not() and SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
      if (arguments == null) capture("unknown-exec-details")
      assertions.checkSucceeds {
        row.assertIsDisplayed()
        val captions = row.fetchSemanticsNode().config[SemanticsProperties.Text].map { it.text }
        assertTrue("Caption UTF16 units expected=${label.length}, actual=${captions.map { it.length }}, finalUnits=${captions.map { it.lastOrNull()?.code }}", captions.any { it == label })
      }
      if (!isCommand) composeRule.onNodeWithText(nativeString("$"), useUnmergedTree = true).assertDoesNotExist()
      row.performClick()
      if (arguments == null) capture("unknown-exec-output")
      composeRule.onNodeWithText(output).assertIsDisplayed()
      if (isCommand) composeRule.onNodeWithText("\nprintf command-ready\nprintf tail-ready").assertIsDisplayed()
      if (index == 1) composeRule.onNodeWithText("description: Check the saved report").assertIsDisplayed()
      if (!isCommand) composeRule.onNodeWithText(nativeString("$"), useUnmergedTree = true).assertDoesNotExist()
      details.performClick()
    }
    resetLiveTools()
    val scriptId = "mixed-script"
    val unpaired = """[{"itemId":"tool:$scriptId","toolCallId":"$scriptId","name":"exec","kind":"tool","phase":"end","title":"Exec","unpairedCall":true}]"""
    val missing = JsonObject(toolResult("mixed-missing", "exec", "aborted", true, toolCallId = scriptId) + ("details" to Json.parseToJsonElement("""{"openclawSyntheticMissingToolResult":true,"reason":"missing_tool_result"}""")))
    val mixedHistory = listOf(source[0].jsonObject, source[1].jsonObject, toolCall(scriptId, "exec", """{"input":"1 + 1"}"""), missing, source[4].jsonObject)
    showToolResults(mixedHistory, preparedActivity("$scriptId-start" to unpaired, "mixed-missing" to unpaired))
    val stored = model.chatMessages.value.toList()
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:$scriptId","toolCallId":"$scriptId","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == scriptId && it.activity?.summary == "Outcome unknown" } } }
    assertions.checkSucceeds { toolGroup().assert(hasText("Outcome unknown")) }
    assertEquals(stored, model.chatMessages.value)
    composeRule.runOnIdle {
      controller.handleGatewayEvent("agent", """{"sessionKey":"$SESSION","stream":"item","data":{"itemId":"tool:$scriptId","toolCallId":"$scriptId","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed"}}""")
    }
    composeRule.waitUntil { composeRule.runOnIdle { model.chatToolActivities.value.any { it.toolCallId == scriptId && it.activity?.status == "completed" } } }
    worked.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    capture("mixed-provisional-collapsed")
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("1 tool outcome unknown")).assertDoesNotExist() }
    worked.performClick()
    toolGroup().assert(hasText("Ran commands")).performClick()
    val scriptRow = composeRule.onNodeWithText(nativeString("Ran a script")).assertIsDisplayed()
    assertions.checkSucceeds { scriptRow.assert(hasClickAction().not()) }
    if (scriptRow.fetchSemanticsNode().config.contains(SemanticsActions.OnClick)) scriptRow.performClick()
    assertions.checkSucceeds { composeRule.onNodeWithText("aborted").assertDoesNotExist() }
    composeRule.onNodeWithText(EARLIER).assertIsDisplayed()
    composeRule.onNodeWithText(FINAL).assertIsDisplayed()
    capture("mixed-provisional-expanded")
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("1 tool outcome unknown")).assertDoesNotExist() }
    assertEquals(stored, model.chatMessages.value)
    val realOutput = "Real output after explicit completion."
    val completed = """[{"itemId":"tool:$scriptId","toolCallId":"$scriptId","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed"}]"""
    showToolResults(
      mixedHistory.dropLast(1) + toolResult("mixed-real", "exec", realOutput, false, toolCallId = scriptId) + mixedHistory.last(),
      preparedActivity("$scriptId-start" to completed, "mixed-missing" to "[]", "mixed-real" to completed),
    )
    val realGroup = toolGroup().assert(hasText("Ran commands"))
    if (realGroup.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Collapsed")) realGroup.performClick()
    val realRow = composeRule.onNode(hasText(nativeString("Ran a script")) and hasClickAction()).assertIsDisplayed()
    if (realRow.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Collapsed")) realRow.performClick()
    composeRule.onNodeWithText(realOutput).assertIsDisplayed()
    composeRule.onNodeWithText("aborted").assertDoesNotExist()
    assertEquals(
      "aborted",
      model.chatMessages.value
        .single { it.entryId == "mixed-missing" }
        .content
        .single()
        .toolActivity
        ?.result,
    )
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
    composeRule.onNodeWithText(nativeString("Tool details")).assertDoesNotExist()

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
    val id = "delta-search"
    val dispatcher = "mcp__openclaw__dispatch_action"
    showToolResults(listOf(toolCall(id, dispatcher, """{"id":"web_search","args":{"query":"Android build notes"}}""")), cursor = "before")
    val result = toolResult("$id-result", dispatcher, "Search result retained.", false, toolCallId = id)
    historyResponse = """{"kind":"delta","messages":[{"sessionKey":"$SESSION","agentId":"main","message":$result}],"deltaCursor":"after","sessionInfo":{"sessionId":"completed-work-proof"},"activity":[{"messageId":"$id-result","items":[{"itemId":"tool:$id","toolCallId":"$id","name":"dispatch_action","kind":"tool","phase":"end","title":"Tool Call","status":"completed","commandBearing":false}]}]}"""
    composeRule.runOnIdle { model.refreshChat() }
    composeRule.waitUntil { composeRule.runOnIdle { !model.chatHistoryLoading.value && model.chatMessages.value.map { it.entryId } == listOf("$id-start", "$id-result") } }
    toolGroup().assert(hasText("Searched"))
    inspectOutput("Web Search", "Search result retained.")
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
    showToolResults(listOf(toolResult("read-error", "read", "", isError = true)))
    composeRule.onNode(hasText(nativeString("Tool activity")) and hasClickAction()).performClick()
    val row = composeRule.onNode(hasClickAction() and hasText(nativeString("Failed")) and hasText("Read"))
    capture("failed-read-collapsed")
    row.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    composeRule.onNodeWithText(nativeString("No output — tool failed."), useUnmergedTree = true).assertDoesNotExist()
    row.performClick()
    composeRule.onNodeWithText(nativeString("No output — tool failed.")).assertIsDisplayed()
    toolGroup().performClick()
    showToolResults(listOf(toolCall("progress", "mcp__openclaw__progress_card", """{"markdown":"Checking files"}"""), toolResult("progress-result", "mcp__openclaw__progress_card", "Progress card updated", false, toolCallId = "progress")))
    val group = toolGroup()
    group.performClick()
    composeRule.onNodeWithText(nativeString("Progress note updated")).assertIsDisplayed().assert(hasClickAction().not())
    group.performClick()
    showToolResults(listOf(toolResult("failed-progress", "mcp__openclaw__progress_card", "validation error", true)))
    inspectOutput(nativeString("Failed"), "validation error")

    val output = "Progress card updated (rev 7, 1/2 done)"
    val saved = ChatMessage("saved-progress", "toolresult", listOf(ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("saved-progress", "mcp__openclaw__progress_card", null, output, false))), 1)
    val cacheName = "progress-writer-${UUID.randomUUID()}.db"
    val copyName = "progress-reader-${UUID.randomUUID()}.db"
    lateinit var writer: GatewayCacheDatabase
    drainWithMainLooper { writer = GatewayCacheDatabase.open(app, cacheName) }
    try {
      drainWithMainLooper { RoomChatTranscriptCache(writer).saveTranscript(AndroidScreenshotFixture.gatewayId, "main", OTHER_SESSION, listOf(saved)) }
    } finally {
      writer.close()
    }
    val closed = app.getDatabasePath(cacheName)
    assertTrue(!File(closed.path + "-wal").exists() || File(closed.path + "-wal").length() == 0L)
    closed.copyTo(app.getDatabasePath(copyName))
    lateinit var reader: GatewayCacheDatabase
    drainWithMainLooper { reader = GatewayCacheDatabase.open(app, copyName) }
    val previousCache = ReflectionHelpers.getField<ChatTranscriptCache?>(controller, "transcriptCache")
    val previousRequest = ReflectionHelpers.getField<suspend (String, String, String?) -> String>(controller, "requestGatewayForGateway")
    try {
      lateinit var payload: String
      drainWithMainLooper {
        payload =
          reader
            .dao()
            .messages(AndroidScreenshotFixture.gatewayId, "main", OTHER_SESSION)
            .single()
            .textPartsJson
      }
      val offline: suspend (String, String, String?) -> String = { _, _, _ -> error("offline") }
      ReflectionHelpers.setField(controller, "transcriptCache", RoomChatTranscriptCache(reader))
      ReflectionHelpers.setField(controller, "requestGatewayForGateway", offline)
      composeRule.runOnIdle { model.switchChatSession(OTHER_SESSION, "main") }
      composeRule.waitUntil { composeRule.runOnIdle { controller.messagesFromCache.value && !model.chatHistoryLoading.value && model.chatMessages.value.size == 1 } }
      val restored =
        checkNotNull(
          model.chatMessages.value
            .single()
            .content
            .single()
            .toolActivity,
        )
      assertEquals(saved.content.single().toolActivity, restored)
      toolGroup().performClick()
      capture("saved-progress-details")
      val progress = composeRule.onNode(hasText(nativeString("Progress update")) and hasClickAction())
      progress.assertIsDisplayed().performClick()
      composeRule.onNodeWithText(output).assertIsDisplayed()
      capture("saved-progress-output")
      lateinit var retainedPayload: String
      drainWithMainLooper {
        retainedPayload =
          reader
            .dao()
            .messages(AndroidScreenshotFixture.gatewayId, "main", OTHER_SESSION)
            .single()
            .textPartsJson
      }
      assertEquals(payload, retainedPayload)
    } finally {
      ReflectionHelpers.setField(controller, "requestGatewayForGateway", previousRequest)
      ReflectionHelpers.setField(controller, "transcriptCache", previousCache)
      reader.close()
      app.deleteDatabase(copyName)
      app.deleteDatabase(cacheName)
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
    showToolResults(listOf(toolResult("cached-lookup", "ToolSearch", "Available tool: read", false)))
    assertions.checkSucceeds { toolGroup().assert(hasText("Searches")) }
    inspectOutput("Searches", "Available tool: read")
    resetLiveTools()
    val provisional = toolCall("provisional-progress", "progress_card", "{}")
    val items = """[{"itemId":"tool:provisional-progress","toolCallId":"provisional-progress","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","unpairedCall":true}]"""
    showToolResults(listOf(provisional), preparedActivity("provisional-progress-start" to items))
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    showToolResults(listOf(provisional, toolResult("clear-result", "progress_card", "Progress card cleared", false, toolCallId = "provisional-progress")))
    composeRule.onNodeWithText(nativeString("Tool activity")).assertDoesNotExist()
    assertions.checkSucceeds { composeRule.onNodeWithText(nativeString("Ready when you are")).assertIsDisplayed() }
    for ((suffix, arguments, label) in listOf(Triple("clear", "{}", "Progress cleared"), Triple("note", """{"markdown":"Checking files"}""", "Progress note updated"))) {
      val id = "uncertain-progress-$suffix"
      val warning = """[{"itemId":"tool:$id","toolCallId":"$id","name":"progress_card","kind":"tool","phase":"end","title":"Progress Card","summary":"Outcome unknown"}]"""
      showToolResults(
        listOf(toolCall(id, "progress_card", arguments), toolResult("$id-result", "progress_card", "", false, toolCallId = id)),
        preparedActivity("$id-start" to warning, "$id-result" to warning),
      )
      val uncertain = toolGroup().assert(hasText("Outcome unknown"))
      uncertain.performClick()
      assertions.checkSucceeds {
        composeRule
          .onNode(hasText(label) and hasClickAction().not())
          .assertExists("Progress receipts must keep the web wording for $suffix arguments")
          .assertIsDisplayed()
      }
      uncertain.performClick()
    }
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
    resetLiveTools()
    showToolResults(
      listOf(toolResult("quiet-poll", "process", "Process finished with useful output.", isError = false)),
      activity = Json.parseToJsonElement("""[{"messageId":"quiet-poll","items":[]}]""").jsonArray,
    )
    val quiet = toolGroup()
    quiet.assertIsDisplayed().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, nativeString("Collapsed")))
    quiet.assert(hasText(nativeString("Tool error")).not())
    quiet.performClick()
    val poll = composeRule.onNode(hasText("Process") and hasClickAction())
    poll.performClick()
    composeRule.onNodeWithText("Process finished with useful output.").assertIsDisplayed()
    poll.performClick()
    quiet.performClick()
    resetLiveTools()
    showToolResults(
      listOf(toolResult("sole-exec", "exec", "Only retained execution output.", false)),
      preparedActivity("sole-exec" to "[]"),
    )
    inspectOutput("Execution details", "Only retained execution output.")
    resetLiveTools()
    val primaryItems = """[{"itemId":"tool:primary-command","toolCallId":"primary-command","name":"exec","kind":"tool","phase":"end","title":"Exec","status":"completed","commandBearing":true}]"""
    for ((command, output) in listOf("sleep 10" to "(no output)\n\n(took 10s)", "printf primary-output" to "Primary command output.")) {
      showToolResults(
        listOf(
          toolResult("secondary-exec", "exec", "Wrapper timing and retained output.", false),
          toolCall("primary-command", "exec", buildJsonObject { put("command", command) }.toString()),
          toolResult("primary-command-result", "exec", output, false, toolCallId = "primary-command"),
        ),
        preparedActivity("secondary-exec" to "[]", "primary-command-start" to primaryItems, "primary-command-result" to primaryItems),
      )
      assertions.checkSucceeds {
        val expanded = toolGroup()
        expanded.performClick()
        composeRule
          .onNode(hasText("Execution details") and hasClickAction())
          .assertExists("Retained wrapper must remain direct when child result is $output")
          .assertIsDisplayed()
          .performClick()
        composeRule.onNodeWithText("Wrapper timing and retained output.").assertIsDisplayed()
        composeRule.onNode(hasText(command) and hasClickAction()).assertIsDisplayed().performClick()
        composeRule.onNodeWithText(output).assertIsDisplayed()
        capture("secondary-exec-default")
        expanded.performClick()
      }
      resetLiveTools()
    }
    val receipts =
      (0 until 20).flatMap { index ->
        val id = "detail-receipt-$index"
        listOf(toolCall(id, "progress_card", """{"markdown":"Still working"}"""), toolResult("$id-result", "progress_card", "Progress card updated", false, toolCallId = id))
      }
    showToolResults(
      listOf(toolResult("bounded-wrapper", "exec", "Wrapper output before the receipt prefix.", false)) + receipts +
        listOf(toolCall("late-command", "exec", """{"command":"printf late-output"}"""), toolResult("late-result", "exec", "late-output", false, toolCallId = "late-command")),
      preparedActivity("bounded-wrapper" to "[]"),
    )
    toolGroup().performClick()
    assertions.checkSucceeds { composeRule.onAllNodes(hasText(nativeString("Progress note updated"))).assertCountEquals(19) }
    composeRule.onNode(hasText("printf late-output") and hasClickAction()).assertDoesNotExist()
    assertions.checkSucceeds {
      val wrapper = hasText("Execution details") and hasClickAction() and hasText(nativeString("Tool activity")).not()
      composeRule.onNode(hasScrollToIndexAction()).performScrollToNode(wrapper)
      composeRule.onNode(wrapper).assertIsDisplayed().performClick()
      composeRule.onNodeWithText("Wrapper output before the receipt prefix.").assertIsDisplayed()
      composeRule.onNode(wrapper).performClick()
    }
    val showAll = hasText("Show all", substring = true) and hasClickAction()
    composeRule.onNode(hasScrollToIndexAction()).performScrollToNode(showAll)
    composeRule.onNode(showAll).assertIsDisplayed().performClick()
    val lateCommand = hasText("printf late-output") and hasClickAction()
    composeRule.onNode(hasScrollToIndexAction()).performScrollToNode(lateCommand)
    composeRule.onNode(lateCommand).assertIsDisplayed().performClick()
    composeRule.onNodeWithText("late-output").assertIsDisplayed()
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
    resetLiveTools()
    val clears =
      (0 until 20).flatMap { index ->
        val id = "detail-clear-$index"
        listOf(toolCall(id, "progress_card", "{}"), toolResult("$id-result", "progress_card", "Progress card cleared", false, toolCallId = id))
      }
    showToolResults(clears + listOf(toolCall("after-clears", "exec", """{"command":"printf visible-after-clears"}"""), toolResult("after-clears-result", "exec", "visible-after-clears", false, toolCallId = "after-clears")))
    val detailsGroup = toolGroup().assertIsDisplayed()
    detailsGroup.performClick()
    assertions.checkSucceeds { composeRule.onAllNodes(hasText(nativeString("Progress cleared")), useUnmergedTree = true).assertCountEquals(0) }
    assertions.checkSucceeds { composeRule.onNode(hasText("Show all", substring = true)).assertDoesNotExist() }
    val commandRow = composeRule.onNode(hasText("printf visible-after-clears") and hasClickAction())
    commandRow.assertIsDisplayed()
    commandRow.performClick()
    composeRule.onNodeWithText("visible-after-clears").assertIsDisplayed()
    commandRow.performClick()
    detailsGroup.performClick()

    val ordinary = listOf("read", "edit", "exec")
    val unknown = "explicit-unknown"
    val unknownItems = """[{"itemId":"tool:$unknown","toolCallId":"$unknown","name":"exec","kind":"tool","phase":"end","title":"Exec","summary":"Outcome unknown","commandBearing":true}]"""
    val unknownResult = JsonObject(toolResult("$unknown-result", "exec", "Retained uncertain output.", false, toolCallId = unknown) + ("details" to Json.parseToJsonElement("""{"status":"completed","exitCode":143,"persistedDetailsTruncated":true,"originalDetailKeys":["exitReason"]}""")))
    val activities = ordinary.map { name -> "ordinary-$name" to """[{"itemId":"tool:ordinary-$name","toolCallId":"ordinary-$name","name":"$name","kind":"tool","phase":"end","title":"$name","status":"completed"}]""" } + listOf("$unknown-start" to unknownItems, "$unknown-result" to unknownItems)
    showToolResults(
      ordinary.map { name -> toolResult("ordinary-$name", name, "Completed ordinary work.", false) } + listOf(toolCall(unknown, "exec", """{"command":"printf outcome-check"}"""), unknownResult),
      preparedActivity(*activities.toTypedArray()),
    )
    val warningGroup = toolGroup()
    if (warningGroup.fetchSemanticsNode().config[SemanticsProperties.StateDescription] == nativeString("Expanded")) warningGroup.performClick()
    val summary = "Read files, Changed files, Ran commands, Outcome unknown"
    val warning = composeRule.onNodeWithText(summary, useUnmergedTree = true).assertIsDisplayed()
    val layouts = mutableListOf<TextLayoutResult>()
    warning.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
    capture("explicit-unknown-collapsed")
    assertions.checkSucceeds {
      val layout = layouts.single()
      assertTrue("The explicit outcome must remain readable", (0 until layout.lineCount).none(layout::isLineEllipsized))
      assertTrue("The explicit outcome must fit its laid-out text", !layout.hasVisualOverflow)
    }
    warningGroup.performClick()
    val uncertain = composeRule.onNode(hasText("printf outcome-check") and hasClickAction())
    assertions.checkSucceeds { uncertain.assert(hasText("Outcome unknown")) }
    uncertain.performClick()
    composeRule.onNodeWithText("Retained uncertain output.").assertIsDisplayed()
    capture("explicit-unknown-output")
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
  ) {
    val group = toolGroup().assertIsDisplayed()
    group.performClick()
    val row = composeRule.onNode(hasText(label, substring = true) and hasClickAction() and hasText(nativeString("Tool activity")).not())
    row.assertIsDisplayed().performClick()
    composeRule.onNodeWithText(output).assertIsDisplayed()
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
