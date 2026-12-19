package ai.openclaw.app

import ai.openclaw.app.gateway.DeviceIdentityStore
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.lang.reflect.Field
import java.util.UUID

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewayDevicePairingRuntimeTest {
  private var gatewayForCleanup: NodeRuntimeGatewayTestFixture? = null

  @After
  fun closeRuntimes() {
    runBlocking { gatewayForCleanup?.close() }
  }

  @Before
  fun clearPlainPrefs() {
    RuntimeEnvironment
      .getApplication()
      .getSharedPreferences("openclaw.node", android.content.Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
  }

  @Test
  fun nodeRefreshKeepsIdsDuringReadsAndRecoversAfterRepeatedFailures() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val self = readField<DeviceIdentityStore>(runtime, "identityStore").loadOrCreate().deviceId

      fun snapshot(state: String) = """{"nodes":[{"nodeId":"$self","connected":true,"approvalState":"$state","pendingRequestId":"request-1"}]}"""

      gateway.controlRuntimeTime()

      fun pendingResponse() {
        gateway.respond = { if (it.method == "node.list") snapshot("pending-approval") else null }
      }

      suspend fun refresh() {
        val job = gateway.captureRefresh { runtime.refreshNodesDevices() }
        gateway.request("node.list")
        gateway.await { job.isCompleted }
      }

      pendingResponse()
      refresh()
      val exact = GatewayNodeCapabilityApproval.PendingApproval("request-1")
      assertEquals(exact, runtime.nodeCapabilityApproval.value)

      fun assertPendingWithoutRequestId() {
        val pending = GatewayNodeCapabilityApproval.PendingApproval(null)
        val nodes = runtime.nodesDevicesSummary.value.nodes
        assertEquals(pending, runtime.nodeCapabilityApproval.value)
        assertEquals(pending, nodes.single().approvalState)
      }

      // A stalled poll must neither hide a fresh ID nor extend it past the original deadline.
      val release = CompletableDeferred<Unit>()
      gateway.respond = {
        if (it.method == "node.list") {
          release.await()
          throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "retry"))
        }
        null
      }
      gateway.clock.advanceTimeBy(29_000)
      val slow = gateway.captureRefresh { runtime.refreshNodesDevices() }
      gateway.request("node.list")
      try {
        assertEquals(exact, runtime.nodeCapabilityApproval.value)
        gateway.clock.advanceTimeBy(1_000)
        gateway.clock.runCurrent()
        assertTrue(runtime.nodesDevicesRefreshing.value)
        assertPendingWithoutRequestId()
      } finally {
        release.complete(Unit)
      }
      gateway.await { slow.isCompleted }
      val reject = gateway.respond
      pendingResponse()
      refresh()
      assertEquals(exact, runtime.nodeCapabilityApproval.value)
      gateway.respond = reject
      repeat(2) {
        refresh()
        assertPendingWithoutRequestId()
      }

      gateway.respond = { if (it.method == "node.list") snapshot("approved") else null }
      refresh()
      assertEquals(GatewayNodeCapabilityApproval.Approved, runtime.nodeCapabilityApproval.value)
      assertEquals(null, runtime.nodesDevicesErrorText.value)
    }

  @Test
  fun approveRefetchesListAndPublishesOnlyVerifiedSuccess() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      seedNodesDevices(runtime, pending = listOf(pendingDevice()))
      gateway.respond = { request ->
        when (request.method) {
          "device.pair.approve" -> {
            """{"requestId":"request-1","device":{"deviceId":"device-1"}}"""
          }

          "device.pair.list" -> {
            """{"pending":[],"paired":[{"deviceId":"device-1","displayName":"Pixel","roles":["operator"],"scopes":["operator.read"],"tokens":[],"approvedAtMs":2}]}"""
          }

          else -> {
            null
          }
        }
      }

      runtime.approveDevicePairing("request-1", "device-1")
      gateway.await { runtime.devicePairingMutation.value == null && runtime.nodesDevicesNoticeText.value != null }

      val requests = gateway.requests.filter { it.method.startsWith("device.pair.") }
      assertEquals(
        listOf("device.pair.approve", "device.pair.list"),
        requests.map { it.method },
      )
      assertEquals("""{"requestId":"request-1"}""", requests.first().params.toString())
      assertEquals("Device approved.", runtime.nodesDevicesNoticeText.value)
      assertEquals(
        listOf("device-1"),
        runtime.nodesDevicesSummary.value.pairedDevices
          .map { it.deviceId },
      )
      assertEquals(emptyList<GatewayPendingDeviceSummary>(), runtime.nodesDevicesSummary.value.pendingDevices)
    }

  @Test
  fun ambiguousWriteKeepsOutcomeUnverifiedAfterListReadback() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      seedNodesDevices(runtime, pending = listOf(pendingDevice()))
      gateway.respond = { request ->
        when (request.method) {
          "device.pair.reject" -> awaitCancellation()
          "device.pair.list" -> """{"pending":[],"paired":[]}"""
          else -> null
        }
      }

      gateway.controlRuntimeTime()
      val mutation = gateway.captureRefresh { runtime.rejectDevicePairing("request-1") }
      gateway.request("device.pair.reject")
      gateway.clock.advanceTimeBy(15_000)
      gateway.await { mutation.isCompleted }
      assertEquals(null, runtime.devicePairingMutation.value)
      assertEquals(
        listOf("device.pair.reject", "device.pair.list"),
        gateway.requests.filter { it.method.startsWith("device.pair.") }.map { it.method },
      )

      assertEquals(null, runtime.nodesDevicesNoticeText.value)
      assertEquals(
        "Could not verify the device pairing change. Refresh and try again.",
        runtime.nodesDevicesErrorText.value,
      )
    }

  @Test
  fun definitivePairingDenialPreservesGatewayErrorMessage() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      seedNodesDevices(runtime, pending = listOf(pendingDevice()))
      gateway.respond = { request ->
        when (request.method) {
          "device.pair.approve" -> {
            throw GatewayRequestRejected(
              ErrorShape("INVALID_REQUEST", "device pairing approval denied"),
            )
          }

          "device.pair.list" -> {
            """{"pending":[{"requestId":"request-1","deviceId":"device-1","roles":["operator"],"scopes":["operator.read"]}],"paired":[]}"""
          }

          else -> {
            null
          }
        }
      }

      runtime.approveDevicePairing("request-1", "device-1")
      gateway.await { runtime.devicePairingMutation.value == null && runtime.nodesDevicesErrorText.value != null }

      assertEquals(null, runtime.nodesDevicesNoticeText.value)
      assertEquals("device pairing approval denied", runtime.nodesDevicesErrorText.value)
    }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.device.pairing.runtime.test.${UUID.randomUUID()}",
        android.content.Context.MODE_PRIVATE,
      )
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs))
    return NodeRuntimeGatewayTestFixture(runtime).also {
      gatewayForCleanup = it
      it.connect(methods = setOf("agents.list", "node.list", "device.pair.list", "device.pair.approve", "device.pair.reject", "device.pair.remove"))
      it.request("device.pair.list")
      it.await { !runtime.nodesDevicesRefreshing.value }
      it.requests.clear()
    }
  }

  private fun seedNodesDevices(
    runtime: NodeRuntime,
    pending: List<GatewayPendingDeviceSummary>,
  ) {
    readField<MutableStateFlow<GatewayNodesDevicesSummary>>(runtime, "_nodesDevicesSummary").value =
      GatewayNodesDevicesSummary(
        nodes = emptyList(),
        pendingDevices = pending,
        pairedDevices = emptyList(),
      )
  }

  private fun pendingDevice(): GatewayPendingDeviceSummary =
    GatewayPendingDeviceSummary(
      requestId = "request-1",
      deviceId = "device-1",
      displayName = "Pixel",
      remoteIp = null,
      roles = listOf("operator"),
      scopes = listOf("operator.read"),
      requestedAtMs = 1L,
      repair = false,
    )

  @Suppress("UNCHECKED_CAST")
  private fun <T> readField(
    target: Any,
    name: String,
  ): T = findField(target, name).get(target) as T

  private fun findField(
    target: Any,
    name: String,
  ): Field =
    target.javaClass
      .getDeclaredField(name)
      .apply { isAccessible = true }
}
