package ai.openclaw.app

import android.content.Context
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31])
class DesktopCommandRuntimeTest {
  @Test
  fun desktopCommandsDropWithoutChatAndDeliverOnlyCurrentSessionOpenAndHide() =
    runTest {
      val app = RuntimeEnvironment.getApplication() as NodeApp
      val prefs = SecurePrefs(app, app.getSharedPreferences("desktop-command-proof", Context.MODE_PRIVATE))
      val runtime = NodeRuntime(app, prefs)
      try {
        runtime.chat.prepareMainSessionKey("agent:main:main")
        ReflectionHelpers.getField<MutableStateFlow<String>>(runtime.chat, "_sessionKey").value = "main"
        ReflectionHelpers.setField(runtime, "operatorConnected", true)
        val page = NodeRuntime.GatewayControlPage(baseUrl = "http://127.0.0.1:19031", tlsFingerprintSha256 = null)
        ReflectionHelpers.getField<MutableStateFlow<NodeRuntime.GatewayControlPage?>>(runtime, "_gatewayControlPage").value = page

        fun event(
          open: Boolean,
          session: String = "agent:main:main",
          agent: String = "main",
        ) {
          ReflectionHelpers.callInstanceMethod<Unit>(
            runtime,
            "handleGatewayEvent",
            ClassParameter.from(String::class.java, "ui.command"),
            ClassParameter.from(String::class.java, """{"agentId":"$agent","sessionKey":"$session","command":{"kind":"panel","panel":"desktop","open":$open,"environmentId":"node:exact-node"}}"""),
          )
        }
        event(true)
        val received = mutableListOf<NodeRuntime.DesktopCommandPresentation>()
        val collector = launch(start = CoroutineStart.UNDISPATCHED) { runtime.desktopCommands.collect { received += it } }
        try {
          runCurrent()
          assertTrue("A command received outside Chat must not replay on entry", received.isEmpty())
          event(true, session = "another-session")
          runCurrent()
          event(true, session = "agent:other:main")
          runCurrent()
          assertTrue(received.isEmpty())
          event(true)
          runCurrent()
          event(false)
          runCurrent()
          assertEquals(listOf(true, false), received.map { it.open })
          assertEquals(listOf("node:exact-node", "node:exact-node"), received.map { it.sourceID })
          assertTrue(received.all { it.page === page && it.sessionKey == "agent:main:main" })

          received.clear()
          runtime.chat.prepareMainSessionKey("global")
          ReflectionHelpers.getField<MutableStateFlow<String>>(runtime.chat, "_sessionKey").value = "global"
          ReflectionHelpers.getField<MutableStateFlow<String?>>(runtime.chat, "_sessionOwnerAgentId").value = "current"
          for (open in listOf(true, false)) {
            event(open, session = "global", agent = "previous")
            runCurrent()
            event(open, session = "global", agent = "current")
            runCurrent()
          }
          assertEquals(listOf(true, false), received.map { it.open })
          assertTrue(received.all { it.agentId == "current" })
        } finally {
          collector.cancel()
        }
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }
}
