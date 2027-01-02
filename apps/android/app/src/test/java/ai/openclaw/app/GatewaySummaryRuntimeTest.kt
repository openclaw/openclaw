package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.ui.usageRefreshVisible
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class GatewaySummaryRuntimeTest {
  private val gateways = mutableListOf<NodeRuntimeGatewayTestFixture>()

  @Before
  fun clearPlainPrefs() {
    RuntimeEnvironment
      .getApplication()
      .getSharedPreferences("openclaw.node", android.content.Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
  }

  @After
  fun closeRuntimes() = runBlocking { gateways.forEach { it.close() } }

  @Test
  fun pairedDeviceTokenCountsPreserveAdmittedRowsAndRevocationCoercion() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      ReflectionHelpers.getField<MutableStateFlow<GatewayDevicePairingCapabilities>>(runtime, "_devicePairingCapabilities").value =
        GatewayDevicePairingCapabilities(canList = true)
      gateway.respond = { request ->
        when (request.method) {
          "node.list" -> {
            """{"nodes":[]}"""
          }

          "device.pair.list" -> {
            """
            {"pending":[],"paired":[
              {"deviceId":"mixed","tokens":[
                null,7,"row",{}, {"role":""},{"role":"  "},{"role":[]},
                {"role":"operator"},{"role":"operator","revokedAtMs":null},
                {"role":"node","revokedAtMs":" 0 "},{"role":"node","revokedAtMs":17},
                {"role":"operator","revokedAtMs":"not a time"},{"role":"operator","revokedAtMs":false},
                {"role":true,"revokedAtMs":{}},{"role":false,"revokedAtMs":-5},{"role":0,"revokedAtMs":" 3 "}
              ]},
              {"deviceId":"missing"},{"deviceId":"null","tokens":null},
              {"deviceId":"malformed","tokens":{}},{"deviceId":"empty","tokens":[]},
              {"deviceId":" "}
            ]}
            """.trimIndent()
          }

          else -> {
            null
          }
        }
      }
      runtime.refreshNodesDevices()
      val summary = withTimeout(5_000) { runtime.nodesDevicesSummary.first { it.pairedDevices.size == 5 } }
      assertTrue(summary.devicePairingAvailable)
      assertEquals(
        listOf(Triple("mixed", 9, 5), Triple("missing", 0, 0), Triple("null", 0, 0), Triple("malformed", 0, 0), Triple("empty", 0, 0)),
        summary.pairedDevices.map { Triple(it.deviceId, it.tokenCount, it.activeTokenCount) },
      )
    }

  @Test
  fun summariesRemainUnknownUntilTheGatewayResponds() =
    runBlocking {
      val runtime = createGateway(connected = false).runtime
      val summaries =
        listOf(
          runtime.channelsState.value,
          runtime.skillsState.value,
          runtime.healthLogsState.value,
          runtime.usageState.value,
        )

      summaries.forEach { assertNull("an unrequested summary is not a successful empty response", it.summary) }
    }

  @Test
  fun skillsFollowTheChatAgentWithoutKeepingAnotherAgentsList() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { request ->
        when (request.method) {
          "skills.status" -> {
            when (val agent = request.params["agentId"]?.jsonPrimitive?.content) {
              "beta" -> throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "beta is unavailable"))
              else -> """{"skills":[{"name":"Skill of $agent","eligible":true}]}"""
            }
          }

          else -> {
            null
          }
        }
      }
      runtime.switchChatSession("agent:alpha:main", "alpha")
      runtime.refreshSkills()
      gateway.await {
        runtime.skillsState.value.summary
          ?.singleOrNull()
          ?.name == "Skill of alpha"
      }

      runtime.switchChatSession("agent:beta:main", "beta")
      runtime.refreshSkills()
      gateway.await { runtime.skillsState.value.errorText != null }
      assertEquals("beta", runtime.skillsAgentId.value)
      assertNull("alpha's skills must not appear under beta", runtime.skillsState.value.summary)
    }

  @Test
  fun aFailedFirstRefreshDoesNotInventAnEmptyChannelSnapshot() =
    runBlocking<Unit> {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val replies = holdChannelReplies(gateway)

      val failed = startHeldChannelRefresh(gateway, replies)
      failed.reject("channels unavailable")
      assertNotNull(runtime.channelsState.value.errorText)
      assertFalse(runtime.channelsState.value.refreshing)
      assertNull("a failed load does not prove that no channels exist", runtime.channelsState.value.summary)

      val successful = startHeldChannelRefresh(gateway, replies)
      successful.complete("""{"channels":{}}""")
      assertNotNull("a successful empty response is still a loaded snapshot", runtime.channelsState.value.summary)
      assertNull(runtime.channelsState.value.errorText)
      replies.close()
    }

  @Test
  fun olderRefreshCompletionKeepsNewerRefreshLoading() =
    runBlocking {
      withOverlappingChannelRefreshes { runtime, older, newer ->
        older.complete(channelSummary("older"))

        assertTrue("the newer refresh still owns loading", runtime.channelsState.value.refreshing)
        assertNull(runtime.channelsState.value.summary)
        assertNull(runtime.channelsState.value.errorText)

        newer.complete(channelSummary("newer"))
        assertEquals(
          "newer",
          checkNotNull(runtime.channelsState.value.summary)
            .channels
            .single()
            .id,
        )
        assertFalse(runtime.channelsState.value.refreshing)
      }
    }

  @Test
  fun capturedRefreshCancellationLeavesAnotherCallersRequestActive() =
    runBlocking {
      val gateway = createGateway()
      gateway.controlRuntimeTime()
      val response = CompletableDeferred<String>()
      gateway.respond = { request -> if (request.method == "channels.status") response.await() else null }
      var other: Job? = null
      try {
        val captured =
          gateway.captureRefresh {
            runBlocking(Dispatchers.Default) {
              other = gateway.captureRefresh { gateway.runtime.refreshChannels() }
            }
            gateway.runtime.refreshChannels()
          }
        gateway.request("channels.status")
        gateway.request("channels.status")
        val otherRequest = checkNotNull(other)
        assertTrue(captured.isActive)
        assertTrue(otherRequest.isActive)

        captured.cancel()
        gateway.await { captured.isCompleted }
        assertTrue("Cancelling the captured request must leave the other caller active", otherRequest.isActive)
        response.complete(channelSummary("other"))
        gateway.await { otherRequest.isCompleted }
        assertFalse(otherRequest.isCancelled)
      } finally {
        response.complete("{}")
      }
    }

  @Test
  fun olderRefreshSuccessCannotReplaceNewerSnapshot() =
    runBlocking {
      withOverlappingChannelRefreshes { runtime, older, newer ->
        newer.complete(channelSummary("newer"))
        older.complete(channelSummary("older"))

        assertEquals(
          "newer",
          checkNotNull(runtime.channelsState.value.summary)
            .channels
            .single()
            .id,
        )
        assertNull(runtime.channelsState.value.errorText)
        assertFalse(runtime.channelsState.value.refreshing)
      }
    }

  @Test
  fun olderRefreshFailureCannotReplaceNewerSuccess() =
    runBlocking {
      withOverlappingChannelRefreshes { runtime, older, newer ->
        newer.complete(channelSummary("newer"))
        older.reject("older refresh failed")

        assertNull("the older failure no longer owns the displayed result", runtime.channelsState.value.errorText)
        assertEquals(
          "newer",
          checkNotNull(runtime.channelsState.value.summary)
            .channels
            .single()
            .id,
        )
        assertFalse(runtime.channelsState.value.refreshing)
      }
    }

  @Test
  fun cancelledRefreshCannotPublishFailureOrClearNewerLoading() =
    runBlocking {
      withOverlappingChannelRefreshes { runtime, older, newer ->
        older.cancel()

        assertNull(runtime.channelsState.value.errorText)
        assertTrue(runtime.channelsState.value.refreshing)
        newer.complete(channelSummary("newer"))
        assertEquals(
          "newer",
          checkNotNull(runtime.channelsState.value.summary)
            .channels
            .single()
            .id,
        )
      }
    }

  @Test
  fun disconnectRetiresHeldSummaryRefreshes() =
    runBlocking {
      withOverlappingChannelRefreshes { runtime, older, newer ->
        runtime.disconnect()
        newer.complete(channelSummary("newer"))
        older.complete(channelSummary("older"))

        assertNull(runtime.channelsState.value.summary)
        assertNull(runtime.channelsState.value.errorText)
        assertFalse(runtime.channelsState.value.refreshing)
      }
    }

  @Test
  fun incompleteUsageConvergesOnACompletedPayload() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val calls = AtomicInteger()
      gateway.respond = { request ->
        if (request.method != "usage.status") {
          null
        } else if (calls.incrementAndGet() == 1) {
          """{"updatedAt":1,"providers":[],"refreshing":true}"""
        } else {
          """{"updatedAt":2,"providers":[{"displayName":"Claude","plan":"Pro","windows":[]}]}"""
        }
      }

      runtime.refreshUsage()
      gateway.request("usage.status")
      gateway.await { !runtime.usageState.value.refreshing && runtime.usageState.value.summary != null }
      gateway.clock.advanceTimeBy(5_000)
      gateway.request("usage.status")
      gateway.await {
        runtime.usageState.value.summary
          ?.providers
          ?.isNotEmpty() == true
      }
      gateway.clock.advanceTimeBy(15_000)
      gateway.awaitWire()
      assertEquals(2, gateway.requests.count { it.method == "usage.status" })
      assertFalse(checkNotNull(runtime.usageState.value.summary).refreshing)
    }

  @Test
  fun incompleteUsageRetriesStayBounded() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        if (request.method != "usage.status") {
          null
        } else {
          """{"updatedAt":1,"providers":[],"refreshing":true}"""
        }
      }

      runtime.refreshUsage()
      gateway.request("usage.status")
      gateway.await { !runtime.usageState.value.refreshing && runtime.usageState.value.summary != null }
      repeat(3) {
        gateway.clock.advanceTimeBy(5_000)
        gateway.request("usage.status")
        gateway.await { !runtime.usageState.value.refreshing }
      }
      gateway.await { runtime.usageState.value.errorText != null }
      gateway.clock.advanceTimeBy(15_000)
      gateway.awaitWire()
      assertEquals(4, gateway.requests.count { it.method == "usage.status" })
      assertFalse(checkNotNull(runtime.usageState.value.summary).refreshing)
      assertFalse(
        usageRefreshVisible(
          requestRefreshing = runtime.usageState.value.refreshing,
          summaryRefreshing = checkNotNull(runtime.usageState.value.summary).refreshing,
        ),
      )
      // Exhausting the retry budget is a failed load, not an empty provider account.
      assertNotNull(runtime.usageState.value.errorText)
    }

  @Test
  fun aTransientFailurePreservesRowsAndStopsTheRetryChain() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val calls = AtomicInteger()
      gateway.respond = { request ->
        if (request.method != "usage.status") {
          null
        } else if (calls.incrementAndGet() == 1) {
          """{"updatedAt":1,"providers":[{"displayName":"Claude","plan":"Pro","windows":[]}],"refreshing":true}"""
        } else {
          throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "usage unavailable"))
        }
      }

      runtime.refreshUsage()
      gateway.request("usage.status")
      gateway.await { !runtime.usageState.value.refreshing && runtime.usageState.value.summary != null }
      gateway.clock.advanceTimeBy(5_000)
      gateway.request("usage.status")
      gateway.await { runtime.usageState.value.errorText != null && !runtime.usageState.value.refreshing }
      gateway.clock.advanceTimeBy(15_000)
      gateway.awaitWire()
      assertEquals(2, gateway.requests.count { it.method == "usage.status" })
      assertEquals("Claude", checkNotNull(runtime.usageState.value.summary).providers.single().displayName)
      assertFalse(checkNotNull(runtime.usageState.value.summary).refreshing)
    }

  private suspend fun createGateway(connected: Boolean = true): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val prefs = app.getSharedPreferences("usage.${UUID.randomUUID()}", android.content.Context.MODE_PRIVATE)
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = prefs))
    return NodeRuntimeGatewayTestFixture(runtime).also {
      gateways += it
      if (connected) it.connect()
    }
  }

  private data class HeldSummaryRequest(
    val gateway: NodeRuntimeGatewayTestFixture,
    val response: CompletableDeferred<String>,
    val job: Job,
  ) {
    suspend fun complete(payload: String) {
      response.complete(payload)
      gateway.await { job.isCompleted }
      job.join()
    }

    suspend fun reject(message: String) {
      response.completeExceptionally(GatewayRequestRejected(ErrorShape("UNAVAILABLE", message)))
      gateway.await { job.isCompleted }
      job.join()
    }

    suspend fun cancel() {
      job.cancel()
      gateway.await { job.isCompleted }
      job.join()
    }
  }

  private fun holdChannelReplies(gateway: NodeRuntimeGatewayTestFixture): Channel<CompletableDeferred<String>> {
    val replies = Channel<CompletableDeferred<String>>(Channel.UNLIMITED)
    gateway.respond = { request ->
      if (request.method == "channels.status") {
        val response = CompletableDeferred<String>()
        replies.send(response)
        response.await()
      } else {
        null
      }
    }
    return replies
  }

  private suspend fun startHeldChannelRefresh(
    gateway: NodeRuntimeGatewayTestFixture,
    replies: Channel<CompletableDeferred<String>>,
  ): HeldSummaryRequest {
    val job = gateway.captureRefresh { gateway.runtime.refreshChannels() }
    gateway.request("channels.status")
    assertTrue("refresh must remain active while its reply is held", job.isActive)
    return HeldSummaryRequest(gateway, withTimeout(2_000) { replies.receive() }, job)
  }

  private suspend fun withOverlappingChannelRefreshes(
    block: suspend (NodeRuntime, HeldSummaryRequest, HeldSummaryRequest) -> Unit,
  ) {
    val gateway = createGateway()
    gateway.controlRuntimeTime()
    val replies = holdChannelReplies(gateway)
    val older = startHeldChannelRefresh(gateway, replies)
    val newer = startHeldChannelRefresh(gateway, replies)
    try {
      block(gateway.runtime, older, newer)
    } finally {
      older.response.complete("{}")
      newer.response.complete("{}")
      replies.close()
    }
  }

  private fun channelSummary(id: String): String = """{"channels":{"$id":{"connected":true}}}"""
}
