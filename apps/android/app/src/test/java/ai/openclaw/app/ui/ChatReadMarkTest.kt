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
import ai.openclaw.app.gateway.GatewayRequestRejected
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import com.google.mlkit.common.sdkinternal.MlKitContext
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
  private val shown = mutableStateOf(1)
  private val store = ViewModelStore()
  private val unreadRows: MutableMap<String, String> = ConcurrentHashMap()
  private val answeredAt: MutableMap<String, Long> = ConcurrentHashMap()
  private val readAt: MutableMap<String, Long> = ConcurrentHashMap()
  private lateinit var app: NodeApp
  private lateinit var runtime: NodeRuntime
  private lateinit var gateway: NodeRuntimeGatewayTestFixture
  private lateinit var prefs: SecurePrefs
  private lateinit var model: MainViewModel
  private var originalRuntime: NodeRuntime? = null

  @Volatile private var reconnects = CompletableDeferred(Unit)

  @Volatile private var histories = CompletableDeferred(Unit)

  @Volatile private var creation = CompletableDeferred("""{"ok":true,"key":"$NEW_CHAT"}""")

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
    prefs = SecurePrefs(app, app.getSharedPreferences("chat-read-mark-${UUID.randomUUID()}", Context.MODE_PRIVATE))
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
          if (key == null) creation.await() else """{"ok":true,"key":"$key"}"""
        }

        "sessions.list" -> {
          """{"sessions":[${listOf(CHAT, OTHER_CHAT, NEW_CHAT, startupChat).joinToString { row(it) }}]}"""
        }

        "chat.history" -> {
          histories.await()
          """{"sessionId":"history","messages":[],"sessionInfo":${row(checkNotNull(request.params["sessionKey"]).jsonPrimitive.content)}}"""
        }

        "sessions.patch" -> {
          if (request.params["unread"] == JsonPrimitive(false)) {
            val read = checkNotNull(key)
            synchronized(unreadRows) {
              if (unreadRows.remove(read, reminder(request.params["expectedMarkedUnreadAt"]?.jsonPrimitive?.longOrNull))) {
                readAt[read] = answeredAt[read] ?: 100
                publish(read)
              }
            }
          }
          "{}"
        }

        else -> {
          null
        }
      }
    }
    bindNodeRuntimeTestFixture(app, runtime)
    model = createModel("chat-read-mark")
    model.setForeground(true)
    runBlocking { gateway.connect(capabilities = setOf("session-unread-ack-contract", "session-scoped-model-catalog")) }
    model.requestHomeDestination(HomeDestination.Chat)
    composeRule.setContent { key(shown.value) { ShellScreen(model) } }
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
  fun answerInANewChatIsReadOnScreen() {
    model.startNewChat()
    awaitSelected(NEW_CHAT)
    publishUnread(NEW_CHAT)
    awaitMarkedRead(NEW_CHAT)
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
  fun answerInThePreviousChatStaysNewWhileANewChatIsCreated() {
    val startupChat = leaveAnUnseenAnswerInTheStartupChat()
    tapNewChatWithASlowGateway()
    histories = CompletableDeferred()
    creation.complete("""{"ok":true,"key":"$NEW_CHAT"}""")
    composeRule.waitUntil(timeoutMillis = 5_000) { runtime.chat.sessionKey.value == NEW_CHAT }
    publishUnread(NEW_CHAT)
    awaitMarkedRead(NEW_CHAT)
    histories.complete(Unit)
    awaitSelected(NEW_CHAT)
    composeRule.waitUntil(timeoutMillis = 5_000) { sessions.single { it.key == startupChat }.unread == true }
  }

  @Test
  fun answerInThePreviousChatStaysNewWhenNewChatIsTappedAgain() {
    tapNewChatWithASlowGateway()
    leaveAnUnseenAnswerInTheStartupChat()
    tapNewChatAgain()
    assertNothingMarkedRead()
    creation.complete("""{"ok":true,"key":"$NEW_CHAT"}""")
    awaitSelected(NEW_CHAT)
    assertNothingMarkedRead()
  }

  @Test
  fun answerInAPickedChatIsReadWhenNewChatIsTappedAgain() {
    val picks = listOf(CHAT, runtime.chat.sessionKey.value)
    tapNewChatWithASlowGateway()
    picks.forEachIndexed { index, key ->
      select(key)
      open(HomeDestination.Connect)
      tapNewChatAgain()
      publishUnread(key)
      composeRule.waitUntil(timeoutMillis = 5_000) { markedRead == picks.take(index + 1) }
    }
    assertEquals(true, runtime.chat.isCreatingSession.value)
  }

  @Test
  fun answerInThePreviousChatIsReadWhenTheNewChatIsRefused() {
    val startupChat = leaveAnUnseenAnswerInTheStartupChat()
    tapNewChatWithASlowGateway()
    creation.completeExceptionally(GatewayRequestRejected(ErrorShape("UNAVAILABLE", "refused")))
    awaitMarkedRead(startupChat)
    composeRule.waitUntil(timeoutMillis = 5_000) { !runtime.chat.isCreatingSession.value }
    creation = CompletableDeferred()
    composeRule.runOnUiThread { model.startNewChat() }
    publishUnread(startupChat)
    composeRule.waitUntil(timeoutMillis = 5_000) { markedRead == listOf(startupChat, startupChat) }
    assertEquals(true, runtime.chat.isCreatingSession.value)
  }

  @Test
  fun answerInAnotherChatOpenedWhileANewChatIsCreatedIsRead() {
    val startupChat = leaveAnUnseenAnswerInTheStartupChat()
    publishUnread(CHAT)
    tapNewChatWithASlowGateway()
    select(CHAT)
    open(HomeDestination.Connect)
    awaitMarkedRead(CHAT)
    assertEquals(true, runtime.chat.isCreatingSession.value)
    open(HomeDestination.Chat)
    select(startupChat)
    composeRule.waitUntil(timeoutMillis = 5_000) { markedRead == listOf(CHAT, startupChat) }
  }

  @Test
  fun answerThatArrivesOnScreenWhileANewChatIsCreatedIsRead() {
    select(CHAT)
    tapNewChatWithASlowGateway()
    publishUnread(CHAT)
    awaitMarkedRead(CHAT)
    assertEquals(true, runtime.chat.isCreatingSession.value)
  }

  @Test
  fun answerBehindAPermissionQuestionIsRead() {
    select(CHAT)
    composeRule.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
    publishUnread(CHAT)
    awaitMarkedRead(CHAT)
    open(HomeDestination.Connect)
    publishUnread(CHAT)
    leaveApp()
    awaitMarkedRead(CHAT)
  }

  @Test
  fun answerInThePreviousChatStaysNewWhenTheNotificationOfAnotherChatIsTapped() {
    val startupChat = runtime.chat.sessionKey.value
    connectAgain()
    leaveApp()
    publishUnread(startupChat)
    publishUnread(CHAT)
    val earlierOperation = ReflectionHelpers.getField<Mutex>(model, "gatewayConfigOperationMutex")
    assertTrue(earlierOperation.tryLock())
    returnThroughNotification(notificationOf(CHAT))
    assertNothingMarkedRead()
    earlierOperation.unlock()
    awaitMarkedRead(CHAT)
    composeRule.waitUntil(timeoutMillis = 5_000) { sessions.single { it.key == startupChat }.unread == true }
  }

  @Test
  fun answersAreStillReadAfterEveryEndOfANotificationTap() {
    val taps =
      listOf(
        listOf(notificationOf(OTHER_CHAT)),
        listOf(notificationOf(CHAT)),
        listOf(notificationOf("agent:main:gone")),
        listOf(notificationOf(OTHER_CHAT, gatewayId = "gone")),
        listOf(notificationOf(OTHER_CHAT), notificationOf(OTHER_CHAT, gatewayId = "gone")),
      )
    (taps.map { it to true } + (taps.first() to false)).forEach { (tapped, connected) ->
      select(CHAT)
      leaveApp()
      if (!connected) {
        reconnects = CompletableDeferred()
        dropConnection()
        composeRule.waitUntil(timeoutMillis = 5_000) { !runtime.gatewayConnectionDisplay.value.isConnected }
      }
      val running =
        model.viewModelScope.coroutineContext.job.children
          .toSet()
      returnThroughNotification(*tapped.toTypedArray())
      reconnects.complete(Unit)
      composeRule.waitUntil("$tapped connected=$connected ends", 5_000) {
        composeRule.runOnIdle {
          model.viewModelScope.coroutineContext.job.children
            .all { it in running }
        }
      }
      open(HomeDestination.Chat)
      select(CHAT)
      val earlier = markedRead.size
      publishUnread(CHAT)
      composeRule.waitUntil("$tapped connected=$connected", 5_000) { composeRule.runOnIdle { markedRead.size > earlier } }
      assertEquals(CHAT, markedRead.last())
    }
  }

  @Test
  fun answerInTheStartupChatIsReadOnScreen() {
    val startupChat = runtime.chat.sessionKey.value
    publishUnread(startupChat)
    awaitMarkedRead(startupChat)
  }

  @Test
  fun answerInAChatOpenedBeforeTheRuntimeStartedIsReadOnScreen() {
    val startupChat = runtime.chat.sessionKey.value
    composeRule.waitForIdle()
    model = createModel("second")
    shown.value = 2
    composeRule.waitForIdle()
    model.requestHomeDestination(HomeDestination.Chat)
    composeRule.waitForIdle()
    model.setForeground(true)
    publishUnread(startupChat)
    awaitMarkedRead(startupChat)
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
  fun reminderOnTheStartupChatStaysWhenTheAppConnectsAgain() {
    val startupChat = runtime.chat.sessionKey.value
    open(HomeDestination.Connect)
    publishUnread(startupChat, markedUnreadAt = 100)
    open(HomeDestination.Chat)
    connectAgain()
    assertNothingMarkedRead()
    select(startupChat)
    awaitMarkedRead(startupChat)
  }

  private fun leaveAnUnseenAnswerInTheStartupChat(): String {
    val startupChat = runtime.chat.sessionKey.value
    open(HomeDestination.Connect)
    publishUnread(startupChat)
    return startupChat
  }

  private fun tapNewChatWithASlowGateway() {
    creation = CompletableDeferred()
    composeRule.runOnUiThread {
      model.startNewChat()
      assertEquals(true, runtime.chat.isCreatingSession.value)
      model.requestHomeDestination(HomeDestination.Chat)
    }
    composeRule.waitForIdle()
    assertNothingMarkedRead()
  }

  private fun tapNewChatAgain() {
    composeRule.runOnUiThread {
      model.startNewChat()
      model.requestHomeDestination(HomeDestination.Chat)
    }
    composeRule.waitForIdle()
  }

  private fun createModel(name: String) = MainViewModel(app, prefs, SavedStateHandle()).also { store.put(name, it) }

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

  private fun connectAgain() {
    val startupChat = runtime.chat.sessionKey.value
    val lists = gateway.requests.count { it.method == "sessions.list" }
    runtime.connect(gateway.endpoint)
    composeRule.waitUntil(timeoutMillis = 5_000) {
      runtime.gatewayConnectionDisplay.value.isConnected && gateway.requests.count { it.method == "sessions.list" } > lists && sessions.any { it.key == startupChat && it.unread != null }
    }
    awaitSelected(startupChat)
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

  private fun notificationOf(
    key: String,
    gatewayId: String = gateway.endpoint.stableId,
  ) = ConversationNotificationTarget(gatewayId, "main", key, "run")

  private fun returnThroughNotification(vararg targets: ConversationNotificationTarget) {
    model.setForeground(true)
    composeRule.runOnUiThread {
      composeRule.activity.lifecycle.addObserver(
        object : DefaultLifecycleObserver {
          override fun onStart(owner: LifecycleOwner) {
            owner.lifecycle.removeObserver(this)
            targets.forEach(model::openConversationNotification)
          }
        },
      )
    }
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
  ) = synchronized(unreadRows) {
    unreadRows[key] = reminder(markedUnreadAt)
    if (markedUnreadAt == null) answeredAt.merge(key, 101, Long::plus)
    publish(key)
  }

  private fun publish(key: String) {
    runtime.chat.handleGatewayEvent("sessions.changed", """{"sessionKey":"$key","session":${row(key)}}""")
  }

  private fun reminder(markedUnreadAt: Long?): String = markedUnreadAt?.let { ""","markedUnreadAt":$it""" }.orEmpty()

  private fun row(key: String): String = """{"key":"$key","agentId":"main","lastActivityAt":${answeredAt[key] ?: 100},"lastReadAt":${readAt[key] ?: 100},"unread":${key in unreadRows}${unreadRows[key].orEmpty()}}"""

  private fun assertNothingMarkedRead() {
    runBlocking { gateway.awaitWire() }
    assertEquals(emptyList<String>(), markedRead)
  }

  private fun awaitMarkedRead(key: String) {
    composeRule.waitUntil(timeoutMillis = 5_000) { composeRule.runOnIdle { markedRead.isNotEmpty() } }
    runBlocking { gateway.awaitWire() }
    assertEquals(listOf(key), markedRead)
  }

  private companion object {
    const val CHAT = "agent:main:work"
    const val OTHER_CHAT = "agent:main:other"
    const val NEW_CHAT = "agent:main:dashboard:new"
  }
}
