package ai.openclaw.wear

import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearRpcMethod
import android.os.Looper
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.IOException
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(application = WearApplication::class, sdk = [35])
class WearSilentPhoneRetryTest {
  private enum class PhoneBehavior { Answering, Silent, SilentOnce, Rejecting, SlowRoster }

  private val sends = mutableListOf<String>()
  private val phones = mutableMapOf<String, PhoneBehavior>()
  private var reachable: String? = "phone-a"
  private lateinit var client: WearProxyClient

  @Test
  fun reachablePhoneThatStopsAnsweringIsNotRequestedForever() {
    for (failure in listOf(PhoneBehavior.Silent, PhoneBehavior.Rejecting, PhoneBehavior.SlowRoster)) {
      withPhones { viewModel ->
        phones["phone-a"] = failure
        viewModel.refresh()
        idleFor(Duration.ofSeconds(60))

        val perReload = if (failure == PhoneBehavior.SlowRoster) 2 else 1
        assertTrue("$failure phone received ${sends.size} requests in 60 s", sends.size <= 2 * perReload)
        assertEquals(WearConversationFailure.PHONE_UNAVAILABLE, viewModel.state.value.failure)
        assertFalse(viewModel.state.value.loading)

        phones["phone-a"] = PhoneBehavior.Answering
        viewModel.refreshAfterReturning()
        idleFor(Duration.ofSeconds(1))
        assertEquals("phone-a", viewModel.state.value.phoneNodeId)
        assertEquals(WearConversationFailure.GATEWAY_OFFLINE, viewModel.state.value.failure)
      }
    }
  }

  @Test
  fun silentPhoneStillRediscoversAReplacementPhoneAfterASamePhoneCapabilityUpdate() {
    withPhones { viewModel ->
      client.updatePreferredPhoneNodeId("phone-a")
      phones["phone-a"] = PhoneBehavior.Silent
      phones["phone-b"] = PhoneBehavior.Answering
      reachable = "phone-b"
      viewModel.refresh()
      idleFor(Duration.ofSeconds(15))

      assertEquals("phone-b", viewModel.state.value.phoneNodeId)
    }
  }

  @Test
  fun phoneLossFromCapabilityUpdateIsHandledAfterTheRetryIsSpent() {
    withPhones { viewModel ->
      phones["phone-a"] = PhoneBehavior.SilentOnce
      viewModel.refresh()
      idleFor(Duration.ofSeconds(15))
      assertEquals("phone-a", viewModel.state.value.phoneNodeId)

      reachable = null
      client.updatePreferredPhoneNodeId(null)
      idleFor(Duration.ofSeconds(1))

      assertEquals(null, viewModel.state.value.phoneNodeId)
      assertEquals(WearConversationFailure.PHONE_UNAVAILABLE, viewModel.state.value.failure)
    }
  }

  private fun withPhones(block: (WearViewModel) -> Unit) {
    val app = RuntimeEnvironment.getApplication() as WearApplication
    val clientField = WearApplication::class.java.getDeclaredField("proxyClient\$delegate").apply { isAccessible = true }
    val repositoryField = WearApplication::class.java.getDeclaredField("gatewayRepository\$delegate").apply { isAccessible = true }
    val previousClient = clientField.get(app)
    val previousRepository = repositoryField.get(app)
    phones.clear()
    phones["phone-a"] = PhoneBehavior.Answering
    sends.clear()
    reachable = "phone-a"
    client =
      WearProxyClient(
        nodeResolver = { reachable },
        transport = { nodeId, _, bytes -> receive(nodeId, bytes) },
      )
    clientField.set(app, lazyOf(client))
    repositoryField.set(app, lazyOf(WearGatewayRepository(client)))
    val owner = WearViewModelTestOwner(app)
    try {
      val viewModel = owner.viewModel
      idleFor(Duration.ofSeconds(1))
      assertEquals("phone-a", viewModel.state.value.phoneNodeId)
      sends.clear()
      block(viewModel)
    } finally {
      owner.viewModelStore.clear()
      idleFor(Duration.ofSeconds(1))
      clientField.set(app, previousClient)
      repositoryField.set(app, previousRepository)
    }
  }

  private suspend fun receive(
    nodeId: String,
    bytes: ByteArray,
  ) {
    sends += nodeId
    val behavior = if (sends.size > MAX_SENDS) PhoneBehavior.Answering else phones.getValue(nodeId)
    if (behavior == PhoneBehavior.Rejecting) throw IOException("companion rejected")
    if (behavior == PhoneBehavior.SilentOnce) {
      phones[nodeId] = PhoneBehavior.Answering
      return
    }
    val request = (WearProtocolCodec.decode(bytes) as WearDecodeResult.Success).message as WearMessage.Request
    val result =
      when {
        behavior == PhoneBehavior.Silent -> {
          return
        }

        behavior == PhoneBehavior.Answering -> {
          buildJsonObject { put("connected", false) }
        }

        request.method == WearRpcMethod.ProxyStatus -> {
          buildJsonObject {
            put("connected", true)
            put("gatewayRoute", "gateway-a")
          }
        }

        request.method == WearRpcMethod.SessionsList -> {
          return
        }

        else -> {
          buildJsonObject { put("sessions", JsonArray(emptyList())) }
        }
      }
    val response = WearMessage.Response(requestId = request.requestId, ok = true, result = result)
    client.handleMessage(nodeId, WearProtocol.RESPONSE_PATH, WearProtocolCodec.encode(response))
  }

  private fun idleFor(duration: Duration) {
    shadowOf(Looper.getMainLooper()).idleFor(duration)
  }

  private companion object {
    const val MAX_SENDS = 50
  }
}
