package ai.openclaw.app.voice

import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.gateway.GatewayRealtimeOfferTransportUnavailable
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveCameraSessionTest {
  private val target = SelectedTalkTarget("gateway", "agent:main:session", "selected")
  private val offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n"

  @Test
  fun createsGatewayOwnedVideoCallAndExchangesOnlyNativeSdp() =
    runTest {
      val requests = mutableListOf<Pair<String, JsonObject>>()
      var released = 0
      var exchanges = 0
      val lease =
        GatewaySession.RequestLease(
          endpointStableId = "gateway",
          exchangeRealtimeOfferImpl = { url, secret, headers, sdp ->
            exchanges += 1
            assertEquals("/plugins/openai/realtime/calls", url)
            assertEquals("ephemeral", secret)
            assertTrue(headers.isEmpty())
            assertEquals(offer, sdp)
            "answer"
          },
        ) { method, params, _, enqueue ->
          enqueue {}
          val request = Json.parseToJsonElement(checkNotNull(params)).jsonObject
          requests.add(method to request)
          if (method == "talk.client.create") created(request) else "{}"
        }
      val session = LiveCameraSession(lease, target, { true }, { released += 1 })
      assertEquals("answer", session.connect(offer))
      assertEquals(1, exchanges)
      val request = requests.single().second
      assertEquals(JsonPrimitive("gpt-live-1.2"), request["model"])
      assertEquals(JsonPrimitive(target.callKey), request["sessionKey"])
      assertEquals(Json.parseToJsonElement("[\"camera-frame\",\"gateway-control-v1\"]"), request["capabilities"])
      session.close()
      session.close()
      assertEquals(1, released)
      assertEquals(listOf("talk.client.create", "talk.client.close"), requests.map { it.first })
      assertEquals(request["voiceSessionId"], requests.last().second["voiceSessionId"])
      assertFalse(session.isCurrent())
    }

  @Test
  fun canceledOpeningClosesAllocatedCallWithoutExchangingOffer() =
    runTest {
      val createStarted = CompletableDeferred<Unit>()
      val finishCreate = CompletableDeferred<Unit>()
      val calls = mutableListOf<String>()
      var exchanges = 0
      val lease =
        GatewaySession.RequestLease(
          endpointStableId = "gateway",
          exchangeRealtimeOfferImpl = { _, _, _, _ ->
            exchanges += 1
            "answer"
          },
        ) { method, params, _, enqueue ->
          enqueue {}
          calls.add(method)
          if (method == "talk.client.create") {
            createStarted.complete(Unit)
            finishCreate.await()
            created(Json.parseToJsonElement(checkNotNull(params)).jsonObject)
          } else {
            "{}"
          }
        }
      val session = LiveCameraSession(lease, target, { true }, {})
      val opening = async { runCatching { session.connect(offer) } }
      createStarted.await()
      session.close()
      finishCreate.complete(Unit)
      assertTrue(opening.await().isFailure)
      assertEquals(0, exchanges)
      assertEquals(listOf("talk.client.create", "talk.client.close"), calls)
    }

  @Test
  fun closesUncertainEnqueuedCreateOnItsOriginalLease() =
    runTest {
      for (enqueued in listOf(false, true)) {
        val requests = mutableListOf<Pair<String, JsonObject>>()
        val lease =
          GatewaySession.RequestLease(endpointStableId = "gateway") { method, params, _, enqueue ->
            val request = Json.parseToJsonElement(checkNotNull(params)).jsonObject
            requests.add(method to request)
            if (method == "talk.client.create") {
              if (!enqueued) throw GatewayRequestNotEnqueued("not sent")
              enqueue {}
              throw GatewayRequestOutcomeUnknown("response lost")
            }
            enqueue {}
            "{}"
          }
        val session = LiveCameraSession(lease, target, { true }, {})
        val failure = runCatching { session.connect(offer) }.exceptionOrNull()
        assertTrue(if (enqueued) failure is GatewayRequestOutcomeUnknown else failure is GatewayRequestNotEnqueued)
        session.close()
        session.close()
        assertEquals(if (enqueued) listOf("talk.client.create", "talk.client.close") else listOf("talk.client.create"), requests.map { it.first })
        if (enqueued) {
          assertEquals(requests.first().second["voiceSessionId"], requests.last().second["voiceSessionId"])
          assertEquals(JsonPrimitive(target.callKey), requests.last().second["sessionKey"])
        }
      }
    }

  @Test
  fun refusesProxyAuthorizationBeforeAllocatingSession() =
    runTest {
      var requests = 0
      val lease =
        GatewaySession.RequestLease(
          endpointStableId = "gateway",
          mediaTransportHeadersImpl = { mapOf("Authorization" to "Basic synthetic") },
        ) { _, _, _, _ ->
          requests += 1
          "{}"
        }
      val session = LiveCameraSession(lease, target, { true }, {})
      assertTrue(runCatching { session.connect(offer) }.exceptionOrNull() is GatewayRealtimeOfferTransportUnavailable)
      assertEquals(0, requests)
    }

  @Test
  fun lateCreateReportsUnconfirmedCleanupThroughTheSessionOwner() =
    runTest {
      val started = CompletableDeferred<Unit>()
      val response = CompletableDeferred<Unit>()
      var cleanupFailures = 0
      val lease =
        GatewaySession.RequestLease(endpointStableId = "gateway") { method, params, _, enqueue ->
          enqueue {}
          if (method == "talk.client.create") {
            started.complete(Unit)
            response.await()
            created(Json.parseToJsonElement(checkNotNull(params)).jsonObject)
          } else {
            throw GatewayRequestOutcomeUnknown("cleanup response lost")
          }
        }
      val session = LiveCameraSession(lease, target, { true }, {}, { cleanupFailures += 1 })
      val opening = async { runCatching { session.connect(offer) } }
      started.await()
      session.close()
      assertEquals(0, cleanupFailures)
      response.complete(Unit)
      assertTrue(opening.await().isFailure)
      session.close()
      assertEquals(1, cleanupFailures)
    }

  @Test
  fun refusesAudioOnlyOfferBeforeAllocatingSession() =
    runTest {
      var requests = 0
      val lease =
        GatewaySession.RequestLease(endpointStableId = "gateway") { _, _, _, _ ->
          requests += 1
          "{}"
        }
      val session = LiveCameraSession(lease, target, { true }, {})
      assertTrue(runCatching { session.connect("v=0\r\nm=audio") }.isFailure)
      assertEquals(0, requests)
    }

  @Test
  fun gatewayErrorWaitsForMatchingCloseAndPreservesFailureClassification() =
    runTest {
      var ownId: JsonPrimitive? = null
      var releases = 0
      val lease =
        GatewaySession.RequestLease(
          endpointStableId = "gateway",
          exchangeRealtimeOfferImpl = { _, _, _, _ -> "answer" },
        ) { method, params, _, enqueue ->
          enqueue {}
          val request = Json.parseToJsonElement(checkNotNull(params)).jsonObject
          if (method == "talk.client.create") {
            ownId = request["voiceSessionId"] as JsonPrimitive
            created(request)
          } else {
            "{}"
          }
        }
      val session = LiveCameraSession(lease, target, { true }, { releases += 1 })
      session.connect(offer)

      fun event(
        id: JsonPrimitive,
        type: String,
      ): String =
        buildJsonObject {
          put("voiceSessionId", id)
          put("talkEvent", buildJsonObject { put("type", JsonPrimitive(type)) })
        }.toString()
      session.handleGatewayEvent("talk.event", event(JsonPrimitive("other-call"), "session.error"))
      session.handleGatewayEvent("talk.event", event(JsonPrimitive("other-call"), "session.closed"))
      assertFalse(session.failedAtGateway)
      session.handleGatewayEvent("talk.event", event(checkNotNull(ownId), "session.error"))
      assertTrue(session.isCurrent())
      assertFalse(session.terminatedByGateway.value)
      assertFalse(session.failedAtGateway)
      assertEquals(0, releases)
      session.handleGatewayEvent("talk.event", event(checkNotNull(ownId), "session.closed"))
      assertFalse(session.isCurrent())
      assertTrue(session.terminatedByGateway.value)
      assertTrue(session.failedAtGateway)
      assertEquals(1, releases)
    }

  private fun created(request: JsonObject): String =
    buildJsonObject {
      put("voiceSessionId", checkNotNull(request["voiceSessionId"]))
      put("transport", JsonPrimitive("webrtc"))
      put("clientSecret", JsonPrimitive("ephemeral"))
      put("offerUrl", JsonPrimitive("/plugins/openai/realtime/calls"))
      put("clientControl", buildJsonObject { put("owner", JsonPrimitive("gateway")) })
    }.toString()
}
