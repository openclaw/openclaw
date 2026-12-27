package ai.openclaw.app.ui

import ai.openclaw.app.ConversationNotificationTarget
import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewayRequestRejected
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import com.google.mlkit.common.sdkinternal.MlKitContext
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w393dp-h873dp-mdpi")
class ChatReadMarkTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()
  private val store = ViewModelStore()
  private val unreadRows: MutableMap<String, String> = ConcurrentHashMap()
  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private lateinit var gateway: NodeRuntimeGatewayTestFixture
  private lateinit var model: MainViewModel
  private var originalRuntime: NodeRuntime? = null

  @Volatile private var chatOpens = CompletableDeferred(Unit)

  @Volatile private var reconnects = CompletableDeferred(Unit)

  @Volatile private var readMarks = CompletableDeferred(Unit)

  @Volatile private var branchReads = CompletableDeferred(Unit)

  private val sessions get() = runtime.chat.sessions.value

  private val markedRead: List<String>
    get() =
      gateway.requests
        .filter { it.method == "sessions.patch" && it.params["unread"] == JsonPrimitive(false) }
        .map { checkNotNull(it.params["key"]).jsonPrimitive.content }

  @Before
  fun setUp() {
    app = RuntimeEnvironment.getApplication() as NodeApp
    originalRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("chat-read-mark-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    prefs.setOnboardingCompleted(true)
    runtime = NodeRuntime(app, prefs, initialReconnectSuppressed = true)
    gateway = NodeRuntimeGatewayTestFixture(runtime)
    val startupChat = runtime.chat.sessionKey.value
    gateway.respond = { request ->
      val key = request.params["key"]?.jsonPrimitive?.content
      when (request.method) {
        "connect" -> {
          reconnects.await()
          null
        }

        "sessions.create" -> {
          chatOpens.await()
          """{"ok":true,"key":"${key ?: NEW_CHAT}"}"""
        }

        "sessions.list" -> {
          val otherAgent = request.params["agentId"] == JsonPrimitive("beta")
          if (otherAgent) chatOpens.await()
          val chats = if (otherAgent) listOf(BETA_CHAT) else listOf(CHAT, OTHER_CHAT, NEW_CHAT, startupChat)
          """{"sessions":[${chats.joinToString { row(it) }}]}"""
        }

        "chat.history" -> {
          """{"sessionId":"history","messages":[]}"""
        }

        "sessions.branches.list" -> {
          branchReads.await()
          """{"branches":[]}"""
        }

        "sessions.patch" -> {
          if (request.params["unread"] == JsonPrimitive(false)) {
            readMarks.await()
            unreadRows.remove(key, reminder(request.params["expectedMarkedUnreadAt"]?.jsonPrimitive?.longOrNull))
          }
          "{}"
        }

        else -> {
          null
        }
      }
    }
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle()).also { store.put("chat-read-mark", it) }
    model.setForeground(true)
    runBlocking { gateway.connect(capabilities = setOf("session-unread-ack-contract", "session-scoped-model-catalog")) }
    model.requestHomeDestination(HomeDestination.Chat)
    composeRule.setContent { ShellScreen(model) }
    composeRule.waitUntil(timeoutMillis = 5_000) { sessions.isNotEmpty() }
  }

  @After
  fun tearDown() {
    composeRule.activityRule.scenario.close()
    store.clear()
    bindNodeRuntimeTestFixture(app, originalRuntime)
    runBlocking { gateway.close() }
  }

  @Test
  fun answerBehindAnotherAppIsReadOnReturn() = verifyReadOnReturn(leave = ::leaveApp, comeBack = ::returnToApp)

  @Test
  fun answerBehindAnotherPageIsReadOnReturn() =
    verifyReadOnReturn(
      leave = { open(HomeDestination.Connect) },
      comeBack = { open(HomeDestination.Chat) },
    )

  @Test
  fun answerBehindTheSidebarIsReadWhenItCloses() =
    verifyReadOnReturn(
      leave = { click("Show Sidebar") },
      comeBack = { click("Hide Sidebar") },
    )

  @Test
  fun answerBehindAHeldSidebarIsReadWhenItCloses() =
    verifyReadOnReturn(
      leave = {
        composeRule.onRoot().performTouchInput {
          down(Offset(4f, centerY))
          moveBy(Offset(60f, 0f))
          moveBy(Offset(60f, 0f))
        }
        composeRule.waitForIdle()
      },
      comeBack = {
        composeRule.onRoot().performTouchInput {
          moveBy(Offset(-120f, 0f))
          up()
        }
      },
    )

  @Test
  fun answerBehindTheSearchScreenIsReadWhenItCloses() =
    verifyReadOnReturn(
      leave = {
        open(HomeDestination.Connect)
        click("Search")
      },
      comeBack = {
        open(HomeDestination.Chat)
        assertNothingMarkedRead()
        click("Close search")
      },
    )

  @Test
  fun answerBehindTheAddGatewayDialogIsReadWhenItCloses() =
    verifyReadOnReturn(
      leave = {
        MlKitContext.initializeIfNeeded(app)
        model.openGatewayAddition()
        composeRule.onNodeWithTag("gateway-addition").assertExists()
      },
      comeBack = { model.dismissGatewayAddition(checkNotNull(model.gatewayAdditionRequest.value)) },
    )

  @Test
  fun answerBehindTheCertificateDialogIsReadWhenItCloses() {
    val prompts = ReflectionHelpers.getField<MutableStateFlow<NodeRuntime.GatewayTrustPrompt?>>(runtime, "_pendingGatewayTrust")
    verifyReadOnReturn(
      leave = {
        prompts.value = NodeRuntime.GatewayTrustPrompt(gateway.endpoint, "aa", NodeRuntime.GatewayConnectAuth(null, null, null))
        composeRule.onNodeWithText("Trust this gateway?").assertExists()
      },
      comeBack = { prompts.value = null },
    )
  }

  @Test
  @Config(qualifiers = "w1000dp-h800dp-mdpi")
  fun answerBehindTheGatewayPickerIsReadWhenItCloses() {
    listOf(gateway.endpoint.stableId, GONE_GATEWAY).forEach {
      runtime.prefs.gatewayRegistry.upsert(GatewayRegistryEntry(it, GatewayRegistryEntryKind.MANUAL, "Gateway"))
    }
    verifyReadOnReturn(
      leave = {
        composeRule.onNodeWithTag("sidebar-gateway-control").performClick()
        composeRule.onNodeWithTag("gateway-picker-sheet").assertExists()
      },
      comeBack = { composeRule.onNodeWithContentDescription("Drag handle").performSemanticsAction(SemanticsActions.Dismiss) },
    )
  }

  @Test
  fun reminderThatOvertakesAReadMarkIsClearedWhenTheChatIsOpenedAgain() {
    select(CHAT)
    readMarks = CompletableDeferred()
    publishUnread(CHAT)
    composeRule.waitUntil(timeoutMillis = 5_000) { markedRead.isNotEmpty() }
    publishUnread(CHAT, markedUnreadAt = 100)
    readMarks.complete(Unit)
    awaitMarkedRead(CHAT)
    publish(CHAT)
    awaitMarkedRead(CHAT)
    model.switchChatSession(CHAT)
    composeRule.waitUntil(timeoutMillis = 5_000) { unreadRows.isEmpty() }
    assertEquals(listOf(CHAT, CHAT), markedRead)
  }

  @Test
  fun answerInANewChatIsReadOnScreen() {
    model.startNewChat()
    awaitSelected(NEW_CHAT)
    publishUnread(NEW_CHAT)
    awaitMarkedRead(NEW_CHAT)
  }

  @Test
  fun answerInANewChatIsReadWhileItsBranchesLoad() {
    branchReads = CompletableDeferred()
    model.startNewChat()
    awaitSelected(NEW_CHAT)
    composeRule.waitUntil(timeoutMillis = 5_000) { gateway.requests.any { it.method == "sessions.branches.list" && it.params["sessionKey"] == JsonPrimitive(NEW_CHAT) } }
    publishUnread(NEW_CHAT)
    awaitMarkedRead(NEW_CHAT)
  }

  @Test
  fun previousAnswerStaysUnreadWhileANewChatOpens() = verifyUntouchedByNewChat(markedUnreadAt = null)

  @Test
  fun previousReminderStaysWhileANewChatOpens() = verifyUntouchedByNewChat(markedUnreadAt = 100)

  @Test
  fun previousAnswerStaysUnreadWhenNewChatIsTappedTwice() {
    startNewChatFromOverview()
    open(HomeDestination.Connect)
    composeRule.onNodeWithText("New chat").performClick()
    composeRule.waitForIdle()
    assertNothingMarkedRead()
  }

  @Test
  fun previousAnswerStaysUnreadWhileACatalogChatOpens() {
    select(CHAT)
    open(HomeDestination.Connect)
    publishUnread(CHAT)
    chatOpens = CompletableDeferred()
    model.requestHomeDestination(HomeDestination.Chat)
    model.createSessionCatalogEntry("codex")
    composeRule.waitForIdle()
    assertNothingMarkedRead()
    chatOpens.complete(Unit)
    awaitSelected(NEW_CHAT)
    assertNothingMarkedRead()
  }

  @Test
  fun previousAnswerIsReadWhenTheNewChatFails() {
    startNewChatFromOverview()
    chatOpens.completeExceptionally(GatewayRequestRejected(ErrorShape("UNAVAILABLE", "create failed")))
    awaitMarkedRead(CHAT)
  }

  @Test
  fun previousAnswerIsReadWhenTheConnectionDropsWhileANewChatOpens() {
    startNewChatFromOverview()
    dropConnection()
    awaitMarkedRead(CHAT)
  }

  @Test
  fun returnToAnUnreadChatWithoutAConnectionShowsNoError() {
    select(CHAT)
    leaveApp()
    publishUnread(CHAT)
    reconnects = CompletableDeferred()
    dropConnection()
    composeRule.waitUntil(timeoutMillis = 5_000) { !runtime.gatewayConnectionDisplay.value.isConnected }
    returnToApp()
    assertNull(runtime.chat.errorText.value)
    reconnects.complete(Unit)
    awaitMarkedRead(CHAT)
    assertNull(runtime.chat.errorText.value)
  }

  @Test
  fun notificationOfAnotherChatLeavesThePreviousAnswerUnread() {
    openNotificationWhileItsChatWaits(gateway.endpoint.stableId)
    awaitMarkedRead(OTHER_CHAT)
  }

  @Test
  fun notificationOfAnUnavailableGatewayLeavesThePreviousAnswerUnread() {
    openNotificationWhileItsChatWaits(GONE_GATEWAY)
    composeRule.waitUntil(timeoutMillis = 5_000) { composeRule.onAllNodesWithText("Gateways").fetchSemanticsNodes().isNotEmpty() }
    assertNothingMarkedRead()
    open(HomeDestination.Chat)
    awaitMarkedRead(CHAT)
  }

  @Test
  fun answerStaysUnreadWhenAnUnavailableGatewayLeadsToSettings() {
    select(CHAT)
    leaveApp()
    publishUnread(CHAT)
    composeRule.mainClock.autoAdvance = false
    model.openConversationNotification(ConversationNotificationTarget(GONE_GATEWAY, "main", OTHER_CHAT, "run"))
    composeRule.waitUntil(timeoutMillis = 5_000) { composeRule.runOnIdle { model.requestedHomeDestination.value == HomeDestination.Settings } }
    returnToApp()
    composeRule.mainClock.autoAdvance = true
    composeRule.waitForIdle()
    assertNothingMarkedRead()
  }

  @Test
  fun answerInTheStartupChatIsReadOnScreen() {
    val startupChat = runtime.chat.sessionKey.value
    publishUnread(startupChat)
    awaitMarkedRead(startupChat)
  }

  @Test
  fun chatSelectedBehindAnotherAppIsReadOnReturn() {
    select(CHAT)
    leaveApp()
    publishUnread(CHAT)
    publishUnread(OTHER_CHAT)
    select(OTHER_CHAT)
    assertNothingMarkedRead()
    returnToApp()
    awaitMarkedRead(OTHER_CHAT)
  }

  @Test
  fun agentsMainChatStaysUnreadWhileItsLastChatOpens() {
    chatOpens = CompletableDeferred()
    model.selectChatAgent("beta")
    publishUnread(runtime.chat.sessionKey.value)
    publishUnread(BETA_CHAT)
    assertNothingMarkedRead()
    chatOpens.complete(Unit)
    awaitMarkedRead(BETA_CHAT)
  }

  @Test
  fun chatPickedWhileAnAgentOpensIsReadOnScreen() {
    chatOpens = CompletableDeferred()
    model.selectChatAgent("beta")
    select(OTHER_CHAT)
    publishUnread(OTHER_CHAT)
    awaitMarkedRead(OTHER_CHAT)
  }

  @Test
  fun chatPickedAgainWhileItsAgentOpensIsReadOnScreen() {
    chatOpens = CompletableDeferred()
    model.selectChatAgent("beta")
    val mainChat = runtime.chat.sessionKey.value
    select(mainChat)
    publishUnread(mainChat)
    awaitMarkedRead(mainChat)
  }

  @Test
  fun chatOfTheAgentPickedLastIsReadOnScreen() {
    select(CHAT)
    chatOpens = CompletableDeferred()
    model.selectChatAgent("beta")
    model.selectChatAgent("main")
    awaitSelected(CHAT)
    publishUnread(CHAT)
    awaitMarkedRead(CHAT)
  }

  @Test
  fun agentsMainChatStaysUnreadWhenAnOlderOpeningEndsFirst() {
    val agentOpens = CompletableDeferred<Unit>().also { chatOpens = it }
    model.selectChatAgent("beta")
    composeRule.waitUntil(timeoutMillis = 5_000) { gateway.requests.any { it.method == "sessions.list" && it.params["agentId"] == JsonPrimitive("beta") } }
    chatOpens = CompletableDeferred()
    model.startNewChat()
    composeRule.waitUntil(timeoutMillis = 5_000) { gateway.requests.any { it.method == "sessions.create" && it.params["agentId"] == JsonPrimitive("beta") } }
    agentOpens.complete(Unit)
    publishUnread(runtime.chat.sessionKey.value)
    assertNothingMarkedRead()
    chatOpens.completeExceptionally(GatewayRequestRejected(ErrorShape("UNAVAILABLE", "create failed")))
    awaitMarkedRead(runtime.chat.sessionKey.value)
  }

  @Test
  fun newChatStaysUnreadWhileANotificationOpensAnotherChat() {
    startNewChatFromOverview()
    val gatewayOperations = ReflectionHelpers.getField<Mutex>(model, "gatewayConfigOperationMutex")
    check(gatewayOperations.tryLock())
    model.openConversationNotification(ConversationNotificationTarget(gateway.endpoint.stableId, "main", OTHER_CHAT, "run"))
    chatOpens.complete(Unit)
    awaitSelected(NEW_CHAT)
    publishUnread(NEW_CHAT)
    assertNothingMarkedRead()
    gatewayOperations.unlock()
    awaitSelected(OTHER_CHAT)
    assertNothingMarkedRead()
  }

  @Test
  fun reminderOnAListedChatStaysUntilItIsOpenedAgain() {
    select(CHAT)
    verifyReminderStaysUntilReopened(CHAT)
  }

  @Test
  fun reminderOnANewChatStaysUntilItIsOpenedAgain() {
    model.startNewChat()
    awaitSelected(NEW_CHAT)
    verifyReminderStaysUntilReopened(NEW_CHAT)
  }

  @Test
  fun reminderOnTheStartupChatStaysUntilItIsOpenedAgain() = verifyReminderStaysUntilReopened(runtime.chat.sessionKey.value)

  @Test
  fun reminderOnTheStartupChatStaysWhenTheAppConnectsAgain() = verifyReminderStaysAfterConnectingAgain()

  @Test
  fun reminderOnTheStartupChatStaysWhenConnectingAgainLeadsBackToIt() = verifyReminderStaysAfterConnectingAgain { select(CHAT) }

  private fun verifyReminderStaysAfterConnectingAgain(prepare: () -> Unit = {}) {
    val startupChat = runtime.chat.sessionKey.value
    open(HomeDestination.Connect)
    publishUnread(startupChat, markedUnreadAt = 100)
    open(HomeDestination.Chat)
    prepare()
    val lists = gateway.requests.count { it.method == "sessions.list" }
    runtime.connect(gateway.endpoint)
    composeRule.waitUntil(timeoutMillis = 5_000) {
      gateway.requests.count { it.method == "sessions.list" } > lists && sessions.any { it.key == startupChat && it.unread != null }
    }
    awaitSelected(startupChat)
    assertNothingMarkedRead()
    select(startupChat)
    awaitMarkedRead(startupChat)
  }

  private fun verifyReminderStaysUntilReopened(key: String) {
    publish(key)
    publishUnread(key, markedUnreadAt = 100)
    leaveApp()
    returnToApp()
    assertNothingMarkedRead()
    open(HomeDestination.Connect)
    open(HomeDestination.Chat)
    assertNothingMarkedRead()
    select(key)
    awaitMarkedRead(key)
  }

  private fun verifyReadOnReturn(
    leave: () -> Unit,
    comeBack: () -> Unit,
  ) {
    select(CHAT)
    leave()
    publishUnread(CHAT)
    assertNothingMarkedRead()
    comeBack()
    awaitMarkedRead(CHAT)
  }

  private fun verifyUntouchedByNewChat(markedUnreadAt: Long?) {
    startNewChatFromOverview(markedUnreadAt)
    chatOpens.complete(Unit)
    awaitSelected(NEW_CHAT)
    assertNothingMarkedRead()
  }

  private fun startNewChatFromOverview(markedUnreadAt: Long? = null) {
    select(CHAT)
    open(HomeDestination.Connect)
    publishUnread(CHAT, markedUnreadAt)
    assertNothingMarkedRead()
    chatOpens = CompletableDeferred()
    composeRule.onNodeWithText("New chat").performClick()
    composeRule.waitForIdle()
    assertNothingMarkedRead()
  }

  private fun openNotificationWhileItsChatWaits(gatewayStableId: String) {
    select(CHAT)
    leaveApp()
    publishUnread(CHAT)
    publishUnread(OTHER_CHAT)
    val target = ConversationNotificationTarget(gatewayStableId, "main", OTHER_CHAT, "run")
    composeRule.activity.lifecycle.addObserver(
      LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_START) model.openConversationNotification(target) },
    )
    val gatewayOperations = ReflectionHelpers.getField<Mutex>(model, "gatewayConfigOperationMutex")
    check(gatewayOperations.tryLock())
    returnToApp()
    assertNothingMarkedRead()
    gatewayOperations.unlock()
  }

  private fun dropConnection() {
    gateway.requests
      .last { it.method == "sessions.list" }
      .socket
      .close(1001, "restart")
  }

  private fun leaveApp() {
    composeRule.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
    model.setForeground(false)
  }

  private fun returnToApp() {
    model.setForeground(true)
    composeRule.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
    composeRule.waitForIdle()
  }

  private fun open(destination: HomeDestination) {
    model.requestHomeDestination(destination)
    composeRule.waitForIdle()
  }

  private fun click(description: String) {
    composeRule.onNodeWithContentDescription(description).performClick()
    composeRule.waitForIdle()
  }

  private fun select(key: String) {
    model.switchChatSession(key)
    awaitSelected(key)
  }

  private fun awaitSelected(key: String) {
    composeRule.waitUntil(timeoutMillis = 5_000) { composeRule.runOnIdle { runtime.chat.sessionKey.value == key && !runtime.chat.historyLoading.value } }
  }

  private fun publishUnread(
    key: String,
    markedUnreadAt: Long? = null,
  ) {
    unreadRows[key] = reminder(markedUnreadAt)
    publish(key)
  }

  private fun publish(key: String) {
    runtime.chat.handleGatewayEvent("sessions.changed", """{"sessionKey":"$key","session":${row(key)}}""")
  }

  private fun reminder(markedUnreadAt: Long?): String = markedUnreadAt?.let { ""","markedUnreadAt":$it""" }.orEmpty()

  private fun row(key: String): String = """{"key":"$key","agentId":"${key.split(":")[1]}","unread":${key in unreadRows}${unreadRows[key].orEmpty()}}"""

  private fun assertNothingMarkedRead() {
    runBlocking { gateway.awaitWire() }
    assertEquals(emptyList<String>(), markedRead)
  }

  private fun awaitMarkedRead(key: String) {
    composeRule.waitUntil(timeoutMillis = 5_000) { markedRead.isNotEmpty() }
    runBlocking { gateway.awaitWire() }
    assertEquals(listOf(key), markedRead)
  }

  private companion object {
    const val GONE_GATEWAY = "manual|gone.example|443"
    const val CHAT = "agent:main:work"
    const val OTHER_CHAT = "agent:main:other"
    const val NEW_CHAT = "agent:main:dashboard:new"
    const val BETA_CHAT = "agent:beta:work"
  }
}
