package ai.openclaw.app.chat

import ai.openclaw.app.gateway.GatewaySession
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatSessionDeviceTest {
  @Test
  fun stoppingNamesTheConfirmedRunSoTheGatewayCanRefuseAnother() =
    runTest {
      val calls = mutableListOf<Pair<String, String?>>()
      val lease =
        GatewaySession.RequestLease("gateway", advertisedMethods = setOf("sessions.move")) { method, params, _, enqueue ->
          enqueue { calls += method to params }
          "{}"
        }
      val placement = """{"state":"active","environmentId":"worker:desk","activeOwnerEpoch":2,"generation":7,"runner":{"kind":"device","deviceId":"desk"}}"""
      val desk = checkNotNull(parseChatSessionDevice(Json.parseToJsonElement(placement).jsonObject))

      assertEquals(ChatDeviceStop.Changed, stopChatOnDevice(lease, "agent:main:launch", "main", desk) { false })
      assertEquals(ChatDeviceStop.Changed, stopChatOnDevice(lease, "agent:main:launch", "main", desk.copy(ownerEpoch = null)) { true })
      assertEquals(emptyList<Pair<String, String?>>(), calls)
      assertEquals(ChatDeviceStop.Stopped, stopChatOnDevice(lease, "agent:main:launch", "main", desk) { true })
      val params = """{"key":"agent:main:launch","agentId":"main","expected":{"generation":7,"environmentId":"worker:desk","ownerEpoch":2},"target":{"kind":"gateway"}}"""
      assertEquals(listOf("sessions.move" to params), calls.toList())
    }
}
