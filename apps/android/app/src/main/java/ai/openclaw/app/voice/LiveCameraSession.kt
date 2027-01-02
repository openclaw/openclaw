package ai.openclaw.app.voice

import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.gateway.GatewayRealtimeOfferRejected
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** The Gateway refused an offer whose own deadline had already passed. */
internal class LiveCallOfferExpired : IllegalStateException("Live call offer expired")

internal class LiveCameraSession(
  private val lease: GatewaySession.RequestLease,
  private val target: SelectedTalkTarget,
  private val isSelected: () -> Boolean,
  private val releaseMicrophone: () -> Unit,
  private val onCleanupFailure: () -> Unit = {},
) {
  private val voiceSessionId = UUID.randomUUID().toString()
  private val stopped = AtomicBoolean(false)
  private val terminalEvent = MutableStateFlow(false)
  private var gatewayErrorSeen = false
  var failedAtGateway = false
    private set
  val terminatedByGateway = terminalEvent.asStateFlow()
  private val closed get() = stopped.get()
  private var allocationAttempted = false
  private var allocationEnqueued = false
  private var createSettled = false
  private var remoteClosed = false

  fun isCurrent(): Boolean = !closed && lease.isCurrent() && isSelected()

  suspend fun connect(sdp: String): String {
    check(isCurrent()) { "Select the original conversation and reconnect before starting live camera." }
    lease.requireRealtimeOfferTransport()
    check(!allocationAttempted) { "Live camera is already connecting." }
    check(sdp.length <= 256 * 1024 && sdp.contains("m=video") && sdp.contains("H264", ignoreCase = true)) {
      "Android System WebView did not negotiate H.264 video. Update WebView and try again."
    }
    allocationAttempted = true
    try {
      val created =
        lease.request(
          "talk.client.create",
          buildJsonObject {
            put("sessionKey", JsonPrimitive(target.callKey))
            put("voiceSessionId", JsonPrimitive(voiceSessionId))
            put("provider", JsonPrimitive("openai"))
            put("model", JsonPrimitive("gpt-live-1.2"))
            put("mode", JsonPrimitive("realtime"))
            put("brain", JsonPrimitive("agent-consult"))
            put("transport", JsonPrimitive("webrtc"))
            put("capabilities", JsonArray(listOf("camera-frame", "gateway-control-v1").map(::JsonPrimitive)))
          }.toString(),
          timeoutMs = 45_000,
        ) { enqueue ->
          check(isCurrent()) { "Live camera conversation changed." }
          enqueue()
          allocationEnqueued = true
        }
      createSettled = true
      check(isCurrent()) { "Live camera conversation changed." }
      val session = Json.parseToJsonElement(created).jsonObject
      check(session.string("transport") == "webrtc" && session.string("voiceSessionId") == voiceSessionId) {
        "Gateway returned an incompatible live camera session. Update the Gateway and try again."
      }
      check((session["clientControl"] as? JsonObject)?.string("owner") == "gateway") {
        "Update the Gateway to use live camera with your OpenClaw agent."
      }
      val headers = (session["offerHeaders"] as? JsonObject)?.mapValues { it.value.jsonPrimitive.content }.orEmpty()
      val expiresAtMs = (session["expiresAt"] as? JsonPrimitive)?.longOrNull
      val answer =
        try {
          lease.exchangeRealtimeOffer(
            checkNotNull(session.string("offerUrl")) { "Gateway returned no live camera offer route." },
            checkNotNull(session.string("clientSecret")) { "Gateway returned no live camera session credential." },
            headers,
            sdp,
          )
        } catch (failure: GatewayRealtimeOfferRejected) {
          throw if (expiresAtMs != null && System.currentTimeMillis() >= expiresAtMs) LiveCallOfferExpired() else failure
        }
      check(isCurrent()) { "Live camera conversation changed." }
      return answer
    } catch (failure: GatewayRequestOutcomeUnknown) {
      createSettled = true
      throw failure
    } finally {
      if (!isCurrent()) withContext(NonCancellable) { closeRemote() }
    }
  }

  fun stop() {
    if (!stopped.compareAndSet(false, true)) return
    releaseMicrophone()
  }

  fun handleGatewayEvent(
    event: String,
    payload: String?,
  ) {
    if (event != "talk.event" || closed || payload == null) return
    val message = runCatching { Json.parseToJsonElement(payload) as? JsonObject }.getOrNull() ?: return
    if (message.string("voiceSessionId") != voiceSessionId) return
    val talkEvent = message["talkEvent"] as? JsonObject ?: return
    if (talkEvent.string("type") == "session.error") gatewayErrorSeen = true
    if (talkEvent.string("type") == "session.closed") {
      failedAtGateway = gatewayErrorSeen
      stop()
      terminalEvent.value = true
    }
  }

  suspend fun close() {
    stop()
    if (createSettled) closeRemote()
  }

  private suspend fun closeRemote() {
    if (!allocationEnqueued || remoteClosed || !lease.isCurrent()) return
    remoteClosed = true
    try {
      lease.request(
        "talk.client.close",
        buildJsonObject {
          put("sessionKey", JsonPrimitive(target.callKey))
          put("voiceSessionId", JsonPrimitive(voiceSessionId))
        }.toString(),
        timeoutMs = 8_000,
      )
    } catch (failure: CancellationException) {
      throw failure
    } catch (_: Exception) {
      onCleanupFailure()
    }
  }
}

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.content
