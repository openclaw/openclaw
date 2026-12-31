package ai.openclaw.app

import ai.openclaw.app.gateway.GatewayEndpoint
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SessionDiffRuntimeTest {
  private val sessionKey = "agent:coder:review-session"
  private val snapshot = """{"sessionKey":"$sessionKey","files":[],"additions":0,"deletions":0}"""

  private var gatewayForCleanup: NodeRuntimeGatewayTestFixture? = null

  @After
  fun tearDown() {
    runBlocking { gatewayForCleanup?.close() }
  }

  @Test
  fun requestKeepsConversationOwnerAndUncommittedScope() {
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        if (request.method == "sessions.diff") {
          assertEquals(sessionKey, request.params["sessionKey"]?.jsonPrimitive?.content)
          assertEquals("coder", request.params["agentId"]?.jsonPrimitive?.content)
          assertEquals("uncommitted", request.params["scope"]?.jsonPrimitive?.content)
          assertFalse(request.params.containsKey("commit"))
          snapshot
        } else {
          null
        }
      }
      assertEquals(
        sessionKey,
        runtime.loadSessionDiff(sessionKey, "coder", gateway.endpoint.stableId).sessionKey,
      )
    }
  }

  @Test
  fun staleGatewayOwnerDoesNotSendRequest() {
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        if (request.method == "sessions.diff") error("must not request another gateway")
        null
      }
      assertThrows(CancellationException::class.java) {
        runBlocking { runtime.loadSessionDiff(sessionKey, "coder", expectedGatewayStableId = "other") }
      }
      gateway.awaitWire()
      assertFalse(gateway.requests.any { it.method == "sessions.diff" })
    }
  }

  @Test
  fun gatewayChangeDuringRequestDiscardsSnapshot() {
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        if (request.method == "sessions.diff") {
          setField(runtime, "connectedEndpoint", GatewayEndpoint.manual("127.0.0.2", gateway.endpoint.port))
          snapshot
        } else {
          null
        }
      }
      assertThrows(CancellationException::class.java) {
        runBlocking {
          runtime.loadSessionDiff(sessionKey, "coder", expectedGatewayStableId = gateway.endpoint.stableId)
        }
      }
    }
  }

  @Test
  fun mismatchedSessionResponseIsRejected() {
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        if (request.method == "sessions.diff") snapshot.replace(sessionKey, "agent:other:session") else null
      }
      assertThrows(IllegalStateException::class.java) {
        runBlocking {
          runtime.loadSessionDiff(sessionKey, "coder", expectedGatewayStableId = gateway.endpoint.stableId)
        }
      }
    }
  }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val prefs = app.getSharedPreferences("openclaw.diff.test.${UUID.randomUUID()}", android.content.Context.MODE_PRIVATE)
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = prefs))
    return NodeRuntimeGatewayTestFixture(runtime).also {
      gatewayForCleanup = it
      it.connect(methods = setOf("agents.list", "sessions.diff"))
    }
  }

  private fun setField(
    runtime: NodeRuntime,
    name: String,
    value: Any?,
  ) {
    NodeRuntime::class.java
      .getDeclaredField(name)
      .apply { isAccessible = true }
      .set(runtime, value)
  }
}
