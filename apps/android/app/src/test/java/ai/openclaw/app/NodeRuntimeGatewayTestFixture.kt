package ai.openclaw.app

import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.node.ConnectionManager
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Delay
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.InternalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.robolectric.util.ReflectionHelpers
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.coroutines.CoroutineContext

@OptIn(ExperimentalCoroutinesApi::class, InternalCoroutinesApi::class)
internal class NodeRuntimeGatewayTestFixture(
  val runtime: NodeRuntime,
  val clock: TestCoroutineScheduler = TestCoroutineScheduler(),
) {
  private val originalScope = ReflectionHelpers.getField<CoroutineScope>(runtime, "scope")
  private val session = ReflectionHelpers.getField<GatewaySession>(runtime, "operatorSession")
  private val consumed = mutableSetOf<GatewayWireRequest>()
  private var controlledScope: CoroutineScope? = null
  private val capturedLaunches = ThreadLocal<MutableList<Job>>()
  private val hellos = ConcurrentHashMap<String, Hello>()
  private val servers = mutableListOf<GatewayWireTestServer>()
  private val wire = createServer()
  private var connectedEndpoint: GatewayEndpoint? = null

  private fun createServer(): GatewayWireTestServer =
    GatewayWireTestServer { request ->
      val hello = hellos[request.gatewayId] ?: Hello()
      val responder = respond
      requests += request
      suspend {
        val payload = responder(request) ?: defaultResponse(request, hello)
        request.reply(payload)
      }
    }.also(servers::add)

  val endpoint get() = wire.endpoint
  val requests = CopyOnWriteArrayList<GatewayWireRequest>()

  @Volatile var respond: suspend (GatewayWireRequest) -> String? = { null }

  private data class Hello(
    val methods: Set<String>? = null,
    val scopes: List<String> = listOf("operator.read", "operator.write", "operator.admin"),
    val capabilities: Set<String>? = null,
    val mainSessionKey: String? = null,
  )

  fun addGateway(): GatewayEndpoint = createServer().endpoint

  suspend fun connect(
    methods: Set<String>? = null,
    scopes: List<String> = listOf("operator.read", "operator.write", "operator.admin"),
    endpoint: GatewayEndpoint = this.endpoint,
    capabilities: Set<String>? = null,
    mainSessionKey: String? = null,
  ) {
    startConnection(methods, scopes, endpoint, capabilities, mainSessionKey)
    await {
      ReflectionHelpers.getField<Boolean>(runtime, "operatorConnected") &&
        runtime.serverName.value == "runtime-wire"
    }
  }

  suspend fun startConnection(
    methods: Set<String>? = null,
    scopes: List<String> = listOf("operator.read", "operator.write", "operator.admin"),
    endpoint: GatewayEndpoint = this.endpoint,
    capabilities: Set<String>? = null,
    mainSessionKey: String? = null,
  ) {
    runtime.disconnect()
    session.disconnectAndJoin()
    ReflectionHelpers.getField<GatewaySession>(runtime, "nodeSession").disconnectAndJoin()
    hellos[endpoint.stableId] = Hello(methods, scopes, capabilities, mainSessionKey)
    connectedEndpoint = endpoint
    ReflectionHelpers.setField(runtime, "connectedEndpoint", endpoint)
    val manager = ReflectionHelpers.getField<ConnectionManager>(runtime, "connectionManager")
    session.connect(endpoint, "synthetic-runtime-proof", null, null, manager.buildOperatorConnectOptions())
  }

  fun controlRuntimeTime() {
    check(controlledScope == null)
    val dispatcher = StandardTestDispatcher(clock)
    val recordingDispatcher =
      object : CoroutineDispatcher(), Delay by dispatcher {
        override fun dispatch(
          context: CoroutineContext,
          block: Runnable,
        ) {
          // Capture the caller's launch, not concurrent callbacks using the same runtime scope.
          capturedLaunches.get()?.add(context.job)
          dispatcher.dispatch(context, block)
        }
      }
    val scope = CoroutineScope(SupervisorJob() + recordingDispatcher)
    controlledScope = scope
    ReflectionHelpers.setField(runtime, "scope", scope)
  }

  fun captureRefresh(action: () -> Unit): Job {
    checkNotNull(controlledScope)
    check(capturedLaunches.get() == null) { "Refresh capture is already active on this caller" }
    val launched = mutableListOf<Job>()
    capturedLaunches.set(launched)
    try {
      action()
    } finally {
      capturedLaunches.remove()
    }
    return launched.single()
  }

  suspend fun request(
    method: String,
    endpoint: GatewayEndpoint = checkNotNull(connectedEndpoint),
  ): GatewayWireRequest {
    var found: GatewayWireRequest? = null
    await {
      found = requests.firstOrNull { it.method == method && it.gatewayId == endpoint.stableId && it !in consumed }
      found != null
    }
    return checkNotNull(found).also { consumed += it }
  }

  suspend fun awaitWire() {
    val endpoint = checkNotNull(connectedEndpoint)
    whilePumping { session.requestForEndpoint(endpoint.stableId, "health", "{}") }
  }

  suspend fun <T> whilePumping(call: suspend () -> T): T =
    coroutineScope {
      val result = async { call() }
      await { result.isCompleted }
      result.await()
    }

  suspend fun await(condition: () -> Boolean) {
    withTimeout(5_000) {
      while (true) {
        controlledScope?.let { clock.runCurrent() }
        if (condition()) return@withTimeout
        delay(1)
      }
    }
  }

  private fun defaultResponse(
    request: GatewayWireRequest,
    hello: Hello,
  ): String =
    when (request.method) {
      "connect" -> {
        buildJsonObject {
          put("server", buildJsonObject { put("host", JsonPrimitive("runtime-wire")) })
          hello.mainSessionKey?.let { key ->
            put("snapshot", buildJsonObject { put("sessionDefaults", buildJsonObject { put("mainSessionKey", JsonPrimitive(key)) }) })
          }
          if (hello.methods != null || hello.capabilities != null) {
            put(
              "features",
              buildJsonObject {
                hello.methods?.let { put("methods", JsonArray(it.map(::JsonPrimitive))) }
                hello.capabilities?.let { put("capabilities", JsonArray(it.map(::JsonPrimitive))) }
              },
            )
          }
          put(
            "auth",
            buildJsonObject {
              put("role", JsonPrimitive("operator"))
              put("scopes", JsonArray(hello.scopes.map(::JsonPrimitive)))
            },
          )
        }.toString()
      }

      "agents.list" -> {
        """{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}"""
      }

      "config.get" -> {
        """{"config":{}}"""
      }

      "users.self", "users.prefs.get" -> {
        """{"status":"no_durable_identity"}"""
      }

      "voicewake.get" -> {
        """{"triggers":["openclaw","claude","computer"]}"""
      }

      else -> {
        "{}"
      }
    }

  suspend fun close() {
    controlledScope?.let { scope ->
      scope.cancel()
      clock.runCurrent()
      ReflectionHelpers.setField(runtime, "scope", originalScope)
    }
    try {
      closeNodeRuntimeTestFixture(runtime)
    } finally {
      val results = servers.map { runCatching { it.close() } }
      results.forEach { it.getOrThrow() }
    }
  }
}
