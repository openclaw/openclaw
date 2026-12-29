package ai.openclaw.app

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.OUTBOX_RENAME_CHANGED_ERROR
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OfflineSlashReconnectWireTest {
  @Test
  fun reconnectPreservesConflictingSessionNameUntilRetry() =
    runBlocking {
      val app = RuntimeEnvironment.getApplication()
      val prefs = SecurePrefs(app, app.getSharedPreferences("slash-reconnect", Context.MODE_PRIVATE)).apply { setManualTls(false) }
      val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.Live, initialForeground = false, initialReconnectSuppressed = true)
      val gateway = NodeRuntimeGatewayTestFixture(runtime)
      val online = CompletableDeferred<Unit>()
      val key = "agent:main:reconnect-check"
      val id = UUID.randomUUID().toString()
      val text = "/name Reconnect check"
      val chat = runtime.chat

      fun sends() = gateway.requests.filter { it.method == "chat.send" && it.params["idempotencyKey"]?.jsonPrimitive?.content == id }

      var label = "Phone title"
      try {
        gateway.respond = { req ->
          val session = req.params["sessionKey"]?.jsonPrimitive?.content
          when (req.method) {
            "chat.history" -> """{"sessionId":"throwaway","messages":[],"sessionInfo":{"key":"$session","sessionId":"throwaway","agentId":"main","label":"$label"}}"""
            "sessions.branches.list" -> """{"branches":[]}"""
            "chat.send" -> """{"runId":"$id","status":"started"}"""
            else -> null
          }
        }
        runtime.connect(gateway.endpoint, NodeRuntime.GatewayConnectAuth("loopback-test-only", null, null))
        gateway.await { chat.healthOk.value }
        val first = gateway.requests.first { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "operator" }
        runtime.switchChatSession(key, "main")
        gateway.await { chat.healthOk.value && chat.sessions.value.any { it.key == key && it.label == "Phone title" } }
        val respond = gateway.respond
        gateway.respond = { req ->
          if (req.method == "connect" && req.params["role"]?.jsonPrimitive?.content == "operator") online.await()
          respond(req)
        }
        check(first.socket.close(1001, "offline"))
        gateway.await { !chat.healthOk.value && runtime.serverName.value == null }
        assertTrue(runtime.sendChatForOwnerAwaitAcceptance(ChatComposerOwner(gateway.endpoint.stableId, "main", key), text, "off", emptyList(), id))
        gateway.await { chat.outboxItems.value.any { it.id == id && it.status == ChatOutboxStatus.Queued } }
        label = "Edited elsewhere"
        online.complete(Unit)
        gateway.await { chat.healthOk.value && (sends().isNotEmpty() || chat.outboxItems.value.any { it.id == id && it.lastError == OUTBOX_RENAME_CHANGED_ERROR }) }
        assertTrue("Command sent before Retry", sends().isEmpty())

        chat.retryOutboxCommand(id)
        gateway.await { sends().isNotEmpty() }
        val sent = sends().single()
        assertTrue(sent.connection != first.connection)
        assertEquals(key, sent.params["sessionKey"]?.jsonPrimitive?.content)
        assertEquals(text, sent.params["message"]?.jsonPrimitive?.content)
      } finally {
        online.complete(Unit)
        gateway.close()
      }
    }
}
