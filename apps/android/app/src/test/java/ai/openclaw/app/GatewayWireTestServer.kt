package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.net.InetAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocketFactory

/** Real WebSocket framing shared by runtime fixtures; domain responses remain with each test. */
internal class GatewayWireTestServer(
  private val onConnection: (Int) -> Unit = {},
  private val httpResponse: (RecordedRequest) -> MockResponse = { MockResponse().setResponseCode(404) },
  tls: SSLSocketFactory? = null,
  private val prepareResponse: (GatewayWireRequest) -> suspend () -> Unit,
) {
  private val json = Json { ignoreUnknownKeys = true }
  private val server = MockWebServer()
  private val workers = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private val failures = CopyOnWriteArrayList<Throwable>()
  private val sequence = AtomicInteger()

  val lastConnection: Int get() = sequence.get()
  val endpoint: GatewayEndpoint

  init {
    if (tls != null) server.useHttps(tls, false)
    server.dispatcher =
      object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
          if (!request.getHeader("Upgrade").equals("websocket", ignoreCase = true)) return httpResponse(request)
          val number = sequence.incrementAndGet()
          onConnection(number)
          return MockResponse().withWebSocketUpgrade(listener(number, request))
        }
      }
    server.start(InetAddress.getByName("127.0.0.1"), 0)
    endpoint = GatewayEndpoint.manual(if (tls == null) "127.0.0.1" else "localhost", server.port, tlsEnabled = tls != null)
  }

  private fun listener(
    number: Int,
    upgrade: RecordedRequest,
  ): WebSocketListener {
    return object : WebSocketListener() {
      private val closed = CompletableDeferred<Unit>()

      override fun onOpen(
        webSocket: WebSocket,
        response: Response,
      ) {
        webSocket.send("""{"type":"event","event":"connect.challenge","payload":{"nonce":"runtime-proof","ts":1700000000123}}""")
      }

      override fun onMessage(
        webSocket: WebSocket,
        text: String,
      ) {
        val frame = json.parseToJsonElement(text).jsonObject
        if (frame["type"]?.jsonPrimitive?.content != "req") return
        val request =
          GatewayWireRequest(
            gatewayId = endpoint.stableId,
            connection = number,
            id = frame.getValue("id"),
            method = frame.getValue("method").jsonPrimitive.content,
            params = frame["params"] as? JsonObject ?: JsonObject(emptyMap()),
            socket = webSocket,
            upgrade = upgrade,
            closed = closed,
          )
        val respond = prepareResponse(request)
        // Capture arrival-time state before dispatch; held replies stay independent.
        workers.launch {
          try {
            respond()
          } catch (error: GatewayRequestRejected) {
            request.reject(error.gatewayError)
          } catch (error: CancellationException) {
            throw error
          } catch (error: Throwable) {
            failures += error
            request.reject(ErrorShape("UNAVAILABLE", error.message ?: "Fixture failed"))
          }
        }
      }

      override fun onClosed(
        webSocket: WebSocket,
        code: Int,
        reason: String,
      ) {
        closed.complete(Unit)
      }

      override fun onFailure(
        webSocket: WebSocket,
        t: Throwable,
        response: Response?,
      ) {
        closed.complete(Unit)
      }

      override fun onClosing(
        webSocket: WebSocket,
        code: Int,
        reason: String,
      ) {
        webSocket.close(code, reason)
      }
    }
  }

  suspend fun close() {
    try {
      workers.coroutineContext.job.cancelAndJoin()
    } finally {
      server.shutdown()
    }
    failures.firstOrNull()?.let { throw AssertionError("Gateway fixture failed", it) }
  }
}

internal class GatewayWireRequest(
  val gatewayId: String,
  val connection: Int,
  private val id: JsonElement,
  val method: String,
  val params: JsonObject,
  val socket: WebSocket,
  val upgrade: RecordedRequest,
  val closed: Deferred<Unit>,
) {
  fun reply(payload: String): Boolean = socket.send("""{"type":"res","id":$id,"ok":true,"payload":$payload}""")

  fun reject(error: ErrorShape): Boolean =
    socket.send(
      buildJsonObject {
        put("type", JsonPrimitive("res"))
        put("id", id)
        put("ok", JsonPrimitive(false))
        put(
          "error",
          buildJsonObject {
            put("code", JsonPrimitive(error.code))
            put("message", JsonPrimitive(error.message))
            put("retryable", JsonPrimitive(error.retryable))
            error.retryAfterMs?.let { put("retryAfterMs", JsonPrimitive(it)) }
            error.details?.let { details ->
              put(
                "details",
                buildJsonObject {
                  details.code?.let { put("code", JsonPrimitive(it)) }
                  put("canRetryWithDeviceToken", JsonPrimitive(details.canRetryWithDeviceToken))
                  details.recommendedNextStep?.let { put("recommendedNextStep", JsonPrimitive(it)) }
                  details.pauseReconnect?.let { put("pauseReconnect", JsonPrimitive(it)) }
                  details.reason?.let { put("reason", JsonPrimitive(it)) }
                  details.method?.let { put("method", JsonPrimitive(it)) }
                  details.requestId?.let { put("requestId", JsonPrimitive(it)) }
                  put("retryable", JsonPrimitive(details.retryable))
                  details.clientMinProtocol?.let { put("clientMinProtocol", JsonPrimitive(it)) }
                  details.clientMaxProtocol?.let { put("clientMaxProtocol", JsonPrimitive(it)) }
                  details.expectedProtocol?.let { put("expectedProtocol", JsonPrimitive(it)) }
                  details.minimumProbeProtocol?.let { put("minimumProbeProtocol", JsonPrimitive(it)) }
                  details.clawhubWarning?.let { put("warning", JsonPrimitive(it)) }
                  details.clawhubTrustCode?.let { put("clawhubTrustCode", JsonPrimitive(it)) }
                  details.savedPluginId?.let { put("persistence", JsonObject(mapOf("operation" to JsonPrimitive("install"), "pluginId" to JsonPrimitive(it)))) }
                  details.missingScope?.let { put("missingScope", JsonPrimitive(it)) }
                  put("requiredScopes", JsonArray(details.requiredScopes.map(::JsonPrimitive)))
                  details.retryAfterMs?.let { put("retryAfterMs", JsonPrimitive(it)) }
                },
              )
            }
          },
        )
      }.toString(),
    )
}
