package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.ui.canFinishOnboarding
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PersonalNodeEnrollmentRuntimeTest {
  @Test
  fun enrollsWhenOperatorIsReadyBeforeNodeRejection() = verifyEnrollment(nodeFirst = false)

  @Test
  fun enrollsWhenNodeRejectionPrecedesOperatorReadiness() = verifyEnrollment(nodeFirst = true)

  @Test
  fun olderGatewayKeepsManualPairingWithoutCallingUnknownMethod() = verifyEnrollment(nodeFirst = false, advertised = false)

  @Test
  fun rejectedEnrollmentDoesNotReconnectOrGrantNodeAccess() = verifyEnrollment(nodeFirst = false, accepted = false)

  @Test
  fun dropsPersonalFlagOnDisconnectAndReconnectWithoutHelloFact() = verifyEnrollment(nodeFirst = false, reconnectAsShared = true)

  private fun verifyEnrollment(
    nodeFirst: Boolean,
    advertised: Boolean = true,
    accepted: Boolean = true,
    reconnectAsShared: Boolean = false,
  ) = runBlocking {
    val app = RuntimeEnvironment.getApplication()
    app
      .getSharedPreferences("openclaw.node", 0)
      .edit()
      .clear()
      .commit()
    val prefs = SecurePrefs(app, securePrefsOverride = app.getSharedPreferences("personal-node-${UUID.randomUUID()}", 0))
    prefs.setManualTls(false)
    val runtime = NodeRuntime(app, prefs, initialReconnectSuppressed = true)
    val approved = AtomicBoolean()
    val nodeAccepted = AtomicBoolean()
    val personalHello = AtomicBoolean(true)
    val requests = CopyOnWriteArrayList<GatewayWireRequest>()
    val operatorReady = CompletableDeferred<Unit>()
    val nodeRejected = CompletableDeferred<Unit>()
    val approvalSeen = CompletableDeferred<Unit>()
    val requestId = "personal-request"
    val wire =
      GatewayWireTestServer { request ->
        requests += request
        suspend {
          when (request.method) {
            "connect" -> {
              val role =
                request.params
                  .getValue("role")
                  .jsonPrimitive.content
              if (role == "operator") {
                if (nodeFirst) {
                  nodeRejected.await()
                  await { ReflectionHelpers.getField<GatewayConnectionProblem?>(runtime, "nodeConnectionProblem")?.requestId == requestId }
                }
                val methods = if (advertised) "\"agents.list\",\"device.pair.approvePersonal\"" else "\"agents.list\""
                request.reply("""{"server":{"host":"Personal node proof"},"features":{"methods":[$methods]},"auth":{"role":"operator","scopes":["operator.read","operator.write"]}}""")
              } else if (approved.get()) {
                nodeAccepted.set(true)
                val personal = if (personalHello.get()) ",\"personalNode\":true" else ""
                request.reply("""{"server":{"host":"Personal node proof"},"auth":{"role":"node","scopes":[]$personal}}""")
              } else {
                if (!nodeFirst) operatorReady.await()
                request.reject(
                  ErrorShape(
                    "INVALID_REQUEST",
                    "Pairing approval required",
                    details = GatewayErrorDetails(code = "PAIRING_REQUIRED", canRetryWithDeviceToken = false, recommendedNextStep = "wait_then_retry", requestId = requestId, reason = "role-upgrade", pauseReconnect = true),
                  ),
                )
                nodeRejected.complete(Unit)
              }
            }

            "agents.list" -> {
              operatorReady.complete(Unit)
              request.reply("""{"defaultId":"main","mainKey":"main","agents":[{"id":"main"}]}""")
            }

            "node.list" -> {
              val device =
                requests
                  .firstOrNull { it.method == "connect" && it.params["role"]?.jsonPrimitive?.content == "node" }
                  ?.params
                  ?.get("device")
                  ?.jsonObject
                  ?.get("id")
                  ?.jsonPrimitive
                  ?.content
              request.reply(if (approved.get() && device != null) """{"nodes":[{"nodeId":"$device","paired":true,"connected":${nodeAccepted.get()},"approvalState":"pending-approval","pendingRequestId":"capabilities"}]}""" else """{"nodes":[]}""")
            }

            "device.pair.approvePersonal" -> {
              assertEquals(
                requestId,
                request.params
                  .getValue("requestId")
                  .jsonPrimitive.content,
              )
              assertEquals(setOf("requestId"), request.params.keys)
              if (accepted) {
                approved.set(true)
                request.reply("""{"requestId":"$requestId","device":{"deviceId":"own-device"}}""")
              } else {
                request.reject(ErrorShape("FORBIDDEN", "Personal enrollment denied"))
              }
              approvalSeen.complete(Unit)
            }

            else -> {
              request.reply("{}")
            }
          }
        }
      }
    try {
      runtime.connect(wire.endpoint, NodeRuntime.GatewayConnectAuth(token = null, bootstrapToken = null, password = null))
      withTimeout(10_000) { nodeRejected.await() }
      if (advertised) {
        withTimeout(10_000) { approvalSeen.await() }
        if (accepted) await { runtime.nodeConnected.value && runtime.nodeIsPersonal.value && runtime.nodeCapabilityApproval.value is GatewayNodeCapabilityApproval.PendingApproval }
      } else {
        await {
          runtime.gatewayConnectionDisplay.value.problem
            ?.isPairingRequired == true
        }
      }
      val approvals = requests.filter { it.method == "device.pair.approvePersonal" }
      assertEquals(if (advertised) 1 else 0, approvals.size)
      val connects = requests.filter { it.method == "connect" }
      val deviceIds =
        connects
          .map {
            it.params
              .getValue("device")
              .jsonObject
              .getValue("id")
              .jsonPrimitive.content
          }.toSet()
      assertEquals(1, deviceIds.size)
      assertFalse(requests.any { it.method == "device.pair.approve" || it.method == "node.pair.approve" })
      assertEquals(advertised && accepted, runtime.nodeConnected.value)
      assertEquals(advertised && accepted, runtime.nodeIsPersonal.value)
      if (advertised && accepted) {
        assertTrue(runtime.nodeCapabilityApproval.value is GatewayNodeCapabilityApproval.PendingApproval)
        assertTrue(
          canFinishOnboarding(
            isConnected = runtime.gatewayConnectionDisplay.value.isConnected,
            isNodeConnected = runtime.nodeConnected.value,
            nodeCapabilityApproval = runtime.nodeCapabilityApproval.value,
            isPersonalNode = runtime.nodeIsPersonal.value,
          ),
        )
      }
      if (advertised && accepted) {
        assertTrue(connects.count { it.params["role"]?.jsonPrimitive?.content == "node" } >= 2)
      } else {
        assertEquals(1, connects.count { it.params["role"]?.jsonPrimitive?.content == "node" })
      }
      if (reconnectAsShared) {
        runtime.disconnect()
        await { !runtime.nodeConnected.value }
        assertFalse(runtime.nodeIsPersonal.value)
        personalHello.set(false)
        nodeAccepted.set(false)
        runtime.connect(wire.endpoint, NodeRuntime.GatewayConnectAuth(token = null, bootstrapToken = null, password = null))
        await { runtime.nodeConnected.value && runtime.nodeCapabilityApproval.value is GatewayNodeCapabilityApproval.PendingApproval }
        assertFalse(runtime.nodeIsPersonal.value)
        assertFalse(
          canFinishOnboarding(
            isConnected = runtime.gatewayConnectionDisplay.value.isConnected,
            isNodeConnected = runtime.nodeConnected.value,
            nodeCapabilityApproval = runtime.nodeCapabilityApproval.value,
            isPersonalNode = runtime.nodeIsPersonal.value,
          ),
        )
      }
    } finally {
      operatorReady.complete(Unit)
      nodeRejected.complete(Unit)
      closeNodeRuntimeTestFixture(runtime)
      wire.close()
    }
  }

  private suspend fun await(condition: () -> Boolean) {
    withTimeout(10_000) {
      while (!condition()) delay(1)
    }
  }
}
