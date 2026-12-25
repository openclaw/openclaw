package ai.openclaw.app.ui

import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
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
    gateway.respond = { request ->
      val key = request.params["key"]?.jsonPrimitive?.content
      when (request.method) {
        "sessions.create" -> """{"ok":true,"key":"${key ?: NEW_CHAT}"}"""
        "sessions.list" -> """{"sessions":[${listOf(CHAT, OTHER_CHAT, NEW_CHAT).joinToString { row(it) }}]}"""
        "chat.history" -> """{"sessionId":"history","messages":[]}"""
        "sessions.patch" -> "{}".also { if (request.params["unread"] == JsonPrimitive(false)) unreadRows.remove(key) }
        else -> null
      }
    }
    bindNodeRuntimeTestFixture(app, runtime)
    model = MainViewModel(app, prefs, SavedStateHandle()).also { store.put("chat-read-mark", it) }
    model.setForeground(true)
    runBlocking { gateway.connect(capabilities = setOf("session-unread-ack-contract")) }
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
  fun answerInANewChatIsReadOnScreen() {
    model.startNewChat()
    awaitSelected(NEW_CHAT)
    publishUnread(NEW_CHAT)
    awaitMarkedRead(NEW_CHAT)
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
    publishUnreadWhileHidden(OTHER_CHAT)
    select(OTHER_CHAT)
    assertNothingMarkedRead()
    returnToApp()
    awaitMarkedRead(OTHER_CHAT)
  }

  @Test
  fun manualReminderSurvivesTheAppSwitchUntilTheChatIsReopened() {
    select(CHAT)
    publishUnread(CHAT, markedUnreadAt = 100)
    leaveApp()
    returnToApp()
    assertNothingMarkedRead()
    open(HomeDestination.Connect)
    assertNothingMarkedRead()
    open(HomeDestination.Chat)
    awaitMarkedRead(CHAT)
  }

  private fun verifyReadOnReturn(
    leave: () -> Unit,
    comeBack: () -> Unit,
  ) {
    select(CHAT)
    leave()
    publishUnreadWhileHidden(CHAT)
    assertNothingMarkedRead()
    comeBack()
    awaitMarkedRead(CHAT)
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
    composeRule.waitUntil(timeoutMillis = 5_000) { runtime.chat.sessionKey.value == key && !runtime.chat.historyLoading.value }
  }

  private fun publishUnread(
    key: String,
    markedUnreadAt: Long? = null,
  ) {
    unreadRows[key] = markedUnreadAt?.let { ""","markedUnreadAt":$it""" }.orEmpty()
    runtime.chat.handleGatewayEvent("sessions.changed", """{"sessionKey":"$key","session":${row(key)}}""")
  }

  private fun publishUnreadWhileHidden(key: String) {
    publishUnread(key)
    val earlierRequests = gateway.requests.size
    runtime.chat.refreshSessions()
    composeRule.waitUntil(timeoutMillis = 5_000) {
      val listRefreshed = gateway.requests.drop(earlierRequests).any { it.method == "sessions.list" }
      val unreadShown = sessions.any { it.key == key && it.unread == true }
      markedRead.isNotEmpty() || (listRefreshed && unreadShown)
    }
  }

  private fun row(key: String): String = """{"key":"$key","agentId":"main","unread":${key in unreadRows}${unreadRows[key].orEmpty()}}"""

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
    const val CHAT = "agent:main:work"
    const val OTHER_CHAT = "agent:main:other"
    const val NEW_CHAT = "agent:main:dashboard:new"
  }
}
