package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.i18n.verbatimText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class GatewayExecApprovalRuntimeTest {
  private val runtimes = mutableListOf<NodeRuntime>()
  private val gateways = mutableListOf<NodeRuntimeGatewayTestFixture>()

  @After
  fun closeRuntimes() {
    runBlocking { gateways.forEach { it.close() } }
    runtimes.forEach(::closeNodeRuntimeTestFixture)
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
  fun globalApprovalKindsKeepSessionAttributionAcrossDetailRefreshAndResolve() =
    runBlocking {
      val gateway = createGateway(unifiedMethods + setOf("plugin.approval.list", "openclaw.approval.list"))
      val runtime = gateway.runtime
      val pluginReads = AtomicInteger()

      fun payload(
        kind: GatewayApprovalKind,
        terminal: Boolean = false,
        title: String = "Review ${kind.wireValue}",
      ): String {
        val base = Json.parseToJsonElement(approval(if (terminal) "denied" else "pending", if (terminal) "deny" else null, kind.wireValue)).jsonObject
        val presentation =
          if (kind == GatewayApprovalKind.Exec) {
            base.getValue("presentation")
          } else {
            buildJsonObject {
              put("kind", kind.wireValue)
              put("title", title)
              put("description", "Prepared action")
              put("allowedDecisions", Json.parseToJsonElement("""["allow-once","deny"]"""))
              if (kind == GatewayApprovalKind.Plugin) put("severity", "info") else put("proposalHash", "a".repeat(64))
            }
          }
        return JsonObject(base + ("presentation" to presentation)).toString()
      }
      gateway.respond = { request ->
        val method = request.method
        when {
          method.endsWith(".approval.list") -> {
            val kind = GatewayApprovalKind.entries.first { method == "${it.eventPrefix}.approval.list" }
            """[{"id":"${kind.wireValue}","createdAtMs":100,"expiresAtMs":4000000000000,"request":{"sessionKey":"agent:main:inactive","command":"private runtime input"}}]"""
          }

          method == "approval.get" -> {
            val id =
              request.params
                .getValue("id")
                .jsonPrimitive.content
            val kind = GatewayApprovalKind.entries.first { it.wireValue == id }
            val title = if (kind == GatewayApprovalKind.Plugin && pluginReads.incrementAndGet() > 1) "Refreshed plugin review" else "Review ${kind.wireValue}"
            """{"approval":${payload(kind, title = title)}}"""
          }

          method == "approval.resolve" -> {
            """{"applied":true,"approval":${payload(GatewayApprovalKind.Plugin, terminal = true)}}"""
          }

          else -> {
            null
          }
        }
      }
      runtime.refreshExecApprovals()
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 3 }
      assertEquals(
        GatewayApprovalKind.entries.toSet(),
        runtime.execApprovalInbox.value.approvals
          .map { it.kind }
          .toSet(),
      )
      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .all { it.sessionKey == "agent:main:inactive" },
      )
      invokeApprovalEvent(runtime, "plugin.approval.requested", """{"id":"plugin"}""")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .firstOrNull { it.kind == GatewayApprovalKind.Plugin }
          ?.title == "Refreshed plugin review"
      }
      assertEquals(
        "agent:main:inactive",
        runtime.execApprovalInbox.value.approvals
          .first { it.kind == GatewayApprovalKind.Plugin }
          .sessionKey,
      )
      runtime.resolveExecApproval("plugin", "deny")
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 2 }
      assertEquals(
        "plugin",
        gateway.requests
          .single { it.method == "approval.resolve" }
          .params
          .getValue("kind")
          .jsonPrimitive.content,
      )
      invokeClearOperatorState(runtime, retirePendingRuns = true)
      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
    }

  @Test
  fun approvalListFailuresPreserveFailedFamiliesWhileExecRefreshes() =
    runBlocking {
      for (failedKinds in listOf(setOf(GatewayApprovalKind.Plugin), setOf(GatewayApprovalKind.SystemAgent), setOf(GatewayApprovalKind.Plugin, GatewayApprovalKind.SystemAgent))) {
        val retained =
          GatewayApprovalKind.entries.map { kind ->
            approvalSummary(id = "${kind.wireValue}-old").copy(kind = kind, sessionKey = "agent:main:inactive")
          }
        val gateway =
          createGateway(
            unifiedMethods + setOf("plugin.approval.list", "openclaw.approval.list"),
            retained + retained.map { it.copy(id = "${it.id}-expired", expiresAtMs = 1) },
          )
        val runtime = gateway.runtime
        gateway.respond = { request ->
          val method = request.method
          when {
            method.endsWith(".approval.list") -> {
              val kind = GatewayApprovalKind.entries.first { method == "${it.eventPrefix}.approval.list" }
              if (kind in failedKinds) throw rejected("UNAVAILABLE", "$method unavailable")
              if (kind == GatewayApprovalKind.Exec) {
                """[{"id":"exec-new","createdAtMs":200,"expiresAtMs":4000000000000}]"""
              } else {
                "[]"
              }
            }

            method == "approval.get" -> {
              val id =
                request.params
                  .getValue("id")
                  .jsonPrimitive.content
              unifiedGet("pending", null, id)
            }

            else -> {
              null
            }
          }
        }

        runtime.refreshExecApprovals()
        waitUntil { runtime.execApprovalInbox.value.errorText != null && !runtime.execApprovalInbox.value.refreshing }

        val approvals = runtime.execApprovalInbox.value.approvals
        assertEquals(
          "Successful exec discovery must publish despite failures in $failedKinds",
          setOf("exec-new") + failedKinds.map { "${it.wireValue}-old" },
          approvals.map { it.id }.toSet(),
        )
        assertEquals(retained.filter { it.kind in failedKinds }, approvals.filter { it.kind in failedKinds })
        assertEquals(
          listOf("exec-new"),
          gateway.requests.filter { it.method == "approval.get" }.map {
            it.params
              .getValue("id")
              .jsonPrimitive.content
          },
        )
        assertEquals(GatewayApprovalKind.entries.map { "${it.eventPrefix}.approval.list" }, gateway.requests.filter { it.method.endsWith(".approval.list") }.map { it.method })
        invokeClearOperatorState(runtime, retirePendingRuns = true)
      }
    }

  @Test
  fun bulkRefreshExpiresEveryPendingDeadlineWithoutAnotherGatewayEvent() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val now = System.currentTimeMillis()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":${now + 500}},{"id":"approval-2","createdAtMs":101,"expiresAtMs":${now + 1500}}]"""
          }

          "approval.get" -> {
            val id =
              request.params
                .getValue("id")
                .jsonPrimitive.content
            unifiedGet("pending", null, id).replace("4000000000000", (now + if (id == "approval-1") 500 else 1500).toString())
          }

          else -> {
            null
          }
        }
      }
      runtime.refreshExecApprovals()
      waitUntil { runtime.execApprovalInbox.value.approvals.size == 2 }
      delay(2000)
      assertTrue(
        "Every pending approval deadline must retire without a refresh",
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
    }

  @Test
  fun anotherSurfaceWinnerClosesLocalCardFromCanonicalResolveResult() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = { request ->
        val method = request.method
        if (method == "approval.resolve") unifiedResolve(applied = false, status = "denied", decision = "deny") else null
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      val requests = approvalRequests(gateway)
      assertEquals(listOf("approval.resolve"), requests.map { it.method })
      assertEquals(
        """{"id":"approval-1","kind":"exec","decision":"allow-once"}""",
        requests.single().params.toString(),
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun exactApprovalIdsCannotCrossTargetThroughKotlinWhitespaceNormalization() =
    runBlocking {
      val controlPrefixedId = "\u001Capproval-1"
      val gateway =
        createGateway(
          approvals =
            listOf(
              approvalSummary(id = controlPrefixedId, commandText = "echo selected"),
              approvalSummary(id = "approval-1", commandText = "echo other"),
            ),
        )
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        val method = request.method
        if (method == "approval.resolve") {
          unifiedResolve(
            applied = true,
            status = "denied",
            decision = "deny",
            id = controlPrefixedId,
          )
        } else {
          null
        }
      }

      runtime.resolveExecApproval(".", "deny")
      gateway.clock.runCurrent()
      gateway.awaitWire()
      assertFalse(gateway.requests.any { it.method == "approval.resolve" })

      runtime.resolveExecApproval(controlPrefixedId, "deny")
      val params = gateway.request("approval.resolve").params
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-1")
      }

      assertEquals(1, gateway.requests.count { it.method == "approval.resolve" })
      assertEquals(controlPrefixedId, params["id"]?.jsonPrimitive?.content)
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.approvals
          .single()
          .id,
      )
    }

  @Test
  fun approvalEventsPreserveExactStringIdsAndRejectNonStrings() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val controlPrefixedId = "\u001Capproval-1"
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.get" -> {
            unifiedGet(status = "pending", decision = null, id = controlPrefixedId)
          }

          "exec.approval.list" -> {
            "[]"
          }

          else -> {
            null
          }
        }
      }

      invokeApprovalEvent(
        runtime,
        "exec.approval.requested",
        """{"id":${JsonPrimitive(controlPrefixedId)}}""",
      )
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.id == controlPrefixedId
      }
      invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":123}""")
      gateway.request("exec.approval.list")

      assertEquals(
        listOf(controlPrefixedId),
        gateway.requests.filter { it.method == "approval.get" }.map {
          it.params
            .getValue("id")
            .jsonPrimitive.content
        },
      )
    }

  @Test
  fun malformedOrMismatchedWriteResultFreezesThenUsesCanonicalReadback() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          // `applied=true` cannot claim a different decision than this phone sent.
          "approval.resolve" -> unifiedResolve(applied = true, status = "allowed", decision = "allow-always")

          "approval.get" -> unifiedGet(status = "allowed", decision = "allow-always")

          else -> null
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(listOf("approval.resolve", "approval.get"), approvalRequests(gateway).map { it.method })
      assertEquals(
        "A prior response already allowed this command and saved the choice.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun unknownWriteOutcomeStaysFrozenAndReconcilesAfterReconnect() =
    runBlocking {
      val runtime = approvalRuntime()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        when (method) {
          "approval.resolve", "approval.get" -> throw GatewayRequestOutcomeUnknown("disconnected")
          else -> error("unexpected method $method")
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText
          ?.startsWith("Resolution outcome unknown") == true
      }
      val frozen =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertEquals("deny", frozen.resolvingDecision)

      invokeClearOperatorState(runtime, retirePendingRuns = false)
      seedConnectedRuntime(runtime, unifiedMethods)
      val reconnectMethods = mutableListOf<String>()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        reconnectMethods += method
        when (method) {
          "exec.approval.list" -> "[]"
          "approval.get" -> unifiedGet(status = "denied", decision = "deny")
          else -> error("unexpected method $method")
        }
      }

      runtime.refreshExecApprovals()
      waitUntil { reconnectMethods.contains("approval.get") && runtime.execApprovalInbox.value.notice != null }

      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun cancelledApprovalRefreshPreservesOwnerStateWithoutPublishingFailure() =
    runBlocking {
      for (cancelledKind in GatewayApprovalKind.entries) {
        val runtime = approvalRuntime(unifiedMethods + setOf("plugin.approval.list", "openclaw.approval.list"))
        val requestStarted = CompletableDeferred<Unit>()
        runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
          check(method.endsWith(".approval.list"))
          if (method == "${cancelledKind.eventPrefix}.approval.list") {
            requestStarted.complete(Unit)
            throw CancellationException("approval gateway generation retired")
          }
          """[{"id":"replacement","createdAtMs":200,"expiresAtMs":4000000000000}]"""
        }

        runtime.refreshExecApprovals()
        withTimeout(2_000) { requestStarted.await() }
        waitUntil { !runtime.execApprovalInbox.value.refreshing }

        val retainedApproval =
          runtime.execApprovalInbox.value.approvals
            .single()
        assertNull(runtime.execApprovalInbox.value.errorText)
        assertEquals("approval-1", retainedApproval.id)
        assertNull(retainedApproval.errorText)
        invokeClearOperatorState(runtime, retirePendingRuns = true)
      }
    }

  @Test
  fun reconnectListHydrationPublishesTerminalForRetainedUnknownWrite() =
    runBlocking {
      val runtime = approvalRuntime()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        when (method) {
          "approval.resolve", "approval.get" -> throw GatewayRequestOutcomeUnknown("disconnected")
          else -> error("unexpected method $method")
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText
          ?.startsWith("Resolution outcome unknown") == true
      }

      invokeClearOperatorState(runtime, retirePendingRuns = false)
      seedConnectedRuntime(runtime, unifiedMethods)
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            unifiedGet(status = "denied", decision = "deny")
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil { runtime.execApprovalInbox.value.notice != null }

      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .isEmpty(),
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun reconnectKeepsInFlightWriteDisabledBeforeRetiredWaiterFails() =
    runBlocking {
      val runtime = approvalRuntime()
      val resolveStarted = CompletableDeferred<Unit>()
      val releaseUnknownOutcome = CompletableDeferred<Unit>()
      val pendingReadCompleted = CompletableDeferred<Unit>()
      val winnerReadStarted = CompletableDeferred<Unit>()
      val releaseWinnerRead = CompletableDeferred<Unit>()
      val approvalReads = AtomicInteger()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        when (method) {
          "approval.resolve" -> {
            resolveStarted.complete(Unit)
            releaseUnknownOutcome.await()
            throw GatewayRequestOutcomeUnknown("disconnected before response")
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            if (approvalReads.incrementAndGet() == 1) {
              pendingReadCompleted.complete(Unit)
              unifiedGet(status = "pending", decision = null)
            } else {
              winnerReadStarted.complete(Unit)
              releaseWinnerRead.await()
              unifiedGet(status = "denied", decision = "deny")
            }
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      withTimeout(10_000) { resolveStarted.await() }

      // GatewaySession runs onDisconnected before failing the retired socket's
      // request waiters. Recreate that production ordering on the same stable ID.
      invokeClearOperatorState(runtime, retirePendingRuns = false)
      seedConnectedRuntime(runtime, unifiedMethods)
      runtime.refreshExecApprovals()
      withTimeout(2_000) { pendingReadCompleted.await() }
      waitUntil { !runtime.execApprovalInbox.value.refreshing }

      val reconnected =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertEquals("deny", reconnected.resolvingDecision)
      assertTrue(reconnected.errorText?.startsWith("Resolution outcome unknown") == true)
      assertFalse(releaseUnknownOutcome.isCompleted)
      assertFalse(winnerReadStarted.isCompleted)

      releaseUnknownOutcome.complete(Unit)
      withTimeout(2_000) { winnerReadStarted.await() }
      releaseWinnerRead.complete(Unit)

      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      assertTrue(approvalReads.get() >= 2)
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun fullRefreshCannotUnlockApprovalWhileResolveRequestIsInFlight() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      val approvalReads = AtomicInteger()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.resolve" -> {
            releaseResolve.await()
            unifiedResolve(applied = true, status = "denied", decision = "deny")
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            approvalReads.incrementAndGet()
            unifiedGet(status = "pending", decision = null)
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "deny") }
      gateway.request("approval.resolve")
      val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
      gateway.await { refresh.isCompleted }

      val inFlight =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertTrue("The held resolve must still be active", resolve.isActive)
      assertEquals("deny", inFlight.resolvingDecision)
      assertNull(inFlight.errorText)
      assertEquals(1, approvalReads.get())

      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      assertEquals(
        "Approval denied.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun unknownWriteInvalidatesRefreshSnapshotBuiltWhileRequestWasInFlight() =
    runBlocking {
      val runtime = twoApprovalRuntime("echo selected", "echo retained")
      val resolveStarted = CompletableDeferred<Unit>()
      val releaseUnknownOutcome = CompletableDeferred<Unit>()
      val retainedReadStarted = CompletableDeferred<Unit>()
      val releaseRetainedRead = CompletableDeferred<Unit>()
      val retainedReadReturning = CompletableDeferred<Unit>()
      val selectedReads = AtomicInteger()
      runtime.gatewayDataRequestOverrideForTests = { _, method, params ->
        when (method) {
          "approval.resolve" -> {
            resolveStarted.complete(Unit)
            releaseUnknownOutcome.await()
            throw GatewayRequestOutcomeUnknown("response lost")
          }

          "exec.approval.list" -> {
            """
            [
              {"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000},
              {"id":"approval-2","createdAtMs":101,"expiresAtMs":4000000000000}
            ]
            """.trimIndent()
          }

          "approval.get" -> {
            val id =
              Json
                .parseToJsonElement(requireNotNull(params))
                .jsonObject["id"]
                ?.jsonPrimitive
                ?.content
                ?: error("missing approval id")
            if (id == "approval-2") {
              retainedReadStarted.complete(Unit)
              releaseRetainedRead.await()
              retainedReadReturning.complete(Unit)
              unifiedGet(status = "pending", decision = null, id = id)
            } else if (selectedReads.incrementAndGet() == 1) {
              unifiedGet(status = "pending", decision = null, id = id)
            } else {
              throw GatewayRequestOutcomeUnknown("readback unavailable")
            }
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      withTimeout(10_000) { resolveStarted.await() }
      runtime.refreshExecApprovals()
      withTimeout(2_000) { retainedReadStarted.await() }

      releaseUnknownOutcome.complete(Unit)
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .firstOrNull { it.id == "approval-1" }
          ?.errorText
          ?.startsWith("Resolution outcome unknown") == true
      }

      releaseRetainedRead.complete(Unit)
      withTimeout(2_000) { retainedReadReturning.await() }
      delay(100)

      val selected =
        runtime.execApprovalInbox.value.approvals
          .first { it.id == "approval-1" }
      assertEquals("deny", selected.resolvingDecision)
      assertTrue(selected.errorText?.startsWith("Resolution outcome unknown") == true)
      assertTrue(
        runtime.execApprovalInbox.value.approvals
          .any { it.id == "approval-2" },
      )
      assertTrue(selectedReads.get() >= 2)
    }

  @Test
  fun canonicalPendingReadbackInvalidatesConcurrentStaleRefresh() =
    runBlocking {
      val runtime = approvalRuntime()
      val pendingReadStarted = CompletableDeferred<Unit>()
      val staleRefreshReadStarted = CompletableDeferred<Unit>()
      val releasePendingRead = CompletableDeferred<Unit>()
      val releaseStaleRefreshRead = CompletableDeferred<Unit>()
      val staleRefreshResponseReturning = CompletableDeferred<Unit>()
      val approvalReads = AtomicInteger()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        when (method) {
          "approval.resolve" -> {
            throw GatewayRequestOutcomeUnknown("response lost")
          }

          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            when (approvalReads.incrementAndGet()) {
              1 -> {
                pendingReadStarted.complete(Unit)
                releasePendingRead.await()
                unifiedGet(status = "pending", decision = null)
              }

              2 -> {
                staleRefreshReadStarted.complete(Unit)
                releaseStaleRefreshRead.await()
                staleRefreshResponseReturning.complete(Unit)
                unifiedGet(status = "pending", decision = null)
              }

              else -> {
                error("unexpected extra approval.get")
              }
            }
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      withTimeout(2_000) { pendingReadStarted.await() }
      runtime.refreshExecApprovals()
      withTimeout(2_000) { staleRefreshReadStarted.await() }

      releasePendingRead.complete(Unit)
      waitUntil {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.resolvingDecision == null &&
            row.errorText == "The Gateway still shows this approval as pending. Review it before trying again."
        } == true
      }

      releaseStaleRefreshRead.complete(Unit)
      withTimeout(2_000) { staleRefreshResponseReturning.await() }
      delay(100)

      val finalRow =
        runtime.execApprovalInbox.value.approvals
          .single()
      assertNull(finalRow.resolvingDecision)
      assertEquals(
        "The Gateway still shows this approval as pending. Review it before trying again.",
        finalRow.errorText,
      )
      assertEquals(2, approvalReads.get())
    }

  @Test
  fun legacyUnknownWriteUnlocksAfterReconnectProvesApprovalStillPending() =
    runBlocking {
      val runtime = approvalRuntime(legacyMethods)
      val initialResolutionFinished = CompletableDeferred<Unit>()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        when (method) {
          "exec.approval.resolve" -> {
            currentCoroutineContext().job.invokeOnCompletion { initialResolutionFinished.complete(Unit) }
            throw GatewayRequestOutcomeUnknown("disconnected")
          }

          "exec.approval.get" -> {
            throw GatewayRequestOutcomeUnknown("disconnected")
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        // The unknown-outcome message appears before the immediate verification read.
        initialResolutionFinished.isCompleted &&
          runtime.execApprovalInbox.value.approvals
            .singleOrNull()
            ?.errorText
            ?.startsWith("Resolution outcome unknown") == true
      }
      assertEquals(
        "deny",
        runtime.execApprovalInbox.value.approvals
          .single()
          .resolvingDecision,
      )

      invokeClearOperatorState(runtime, retirePendingRuns = false)
      seedConnectedRuntime(runtime, legacyMethods)
      val reconnectMethods = mutableListOf<String>()
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        reconnectMethods += method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "exec.approval.get" -> {
            legacyGet()
          }

          "exec.approval.resolve" -> {
            """{"ok":true}"""
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.resolvingDecision == null &&
            row.errorText == "The Gateway still shows this approval as pending. Review it before trying again."
        } == true
      }

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(
        listOf(
          "exec.approval.list",
          "exec.approval.get",
          "exec.approval.get",
          "exec.approval.resolve",
        ),
        reconnectMethods,
      )
    }

  @Test
  fun legacySuccessUsesNeutralWinnerAttribution() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "exec.approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        """{"ok":true}"""
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(
        "Gateway recorded approval once.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun resolutionEventWinsRaceAgainstLateLocalResponse() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "approval.resolve" -> {
            releaseResolve.await()
            unifiedResolve(applied = true, status = "allowed", decision = "allow-once")
          }

          "approval.get" -> {
            unifiedGet(status = "denied", decision = "deny")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "allow-once") }
      gateway.request("approval.resolve")
      invokeApprovalEvent(
        runtime,
        "exec.approval.resolved",
        """{"id":"approval-1","decision":"deny","resolvedBy":"other","ts":150}""",
      )
      gateway.await {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )

      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun legacyResolutionEventWinsBeforeLateResponseAndListFailure() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary(commandText = "echo selected"), approvalSummary(id = "approval-2", commandText = "echo retained")))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.resolve" -> {
            releaseResolve.await()
            """{"ok":true}"""
          }

          "exec.approval.list", "exec.approval.get" -> {
            throw rejected("UNAVAILABLE", "$method failed")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "allow-once") }
      gateway.request("exec.approval.resolve")
      invokeApprovalEvent(
        runtime,
        "exec.approval.resolved",
        """{"id":"approval-1","decision":"deny","resolvedBy":"other","ts":150,"request":{}}""",
      )

      assertEquals(
        listOf("approval-2"),
        runtime.execApprovalInbox.value.approvals
          .map { it.id },
      )
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
      assertEquals(listOf("exec.approval.resolve"), approvalRequests(gateway).map { it.method })

      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )

      val refresh = gateway.captureRefresh { runtime.refreshExecApprovals() }
      gateway.await { refresh.isCompleted }
      assertTrue(runtime.execApprovalInbox.value.errorText != null)

      assertEquals(listOf("exec.approval.resolve", "exec.approval.list"), approvalRequests(gateway).map { it.method })
      assertEquals(
        listOf("approval-2"),
        runtime.execApprovalInbox.value.approvals
          .map { it.id },
      )
    }

  @Test
  fun legacyAlreadyResolvedRejectionRetiresExactCardWithoutEvent() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary(commandText = "echo selected"), approvalSummary(id = "approval-2", commandText = "echo retryable")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "exec.approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        val request = rpc.params
        val id =
          request["id"]
            ?.jsonPrimitive
            ?.content
            ?: error("missing approval id")
        val reason = if (id == "approval-1") "APPROVAL_ALREADY_RESOLVED" else "OTHER_REJECTION"
        throw rejected("INVALID_REQUEST", "approval rejected", reason)
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }

      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )
      assertEquals(
        "A prior response already resolved this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
      assertTrue(
        runtime.execApprovalInbox.value.notice
          ?.warning == true,
      )

      runtime.resolveExecApproval("approval-2", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.id == "approval-2" &&
            row.resolvingDecision == null &&
            row.errorText == "Could not resolve approval. Refresh and try again."
        } == true
      }

      assertEquals(
        listOf("approval-1", "approval-2"),
        gateway.requests.filter { it.method == "exec.approval.resolve" }.map {
          it.params
            .getValue("id")
            .jsonPrimitive.content
        },
      )
    }

  @Test
  fun legacyAlreadyResolvedRacingMethodsEpochBumpReconcilesWrite() =
    runBlocking {
      val gateway = createGateway(legacyMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.controlRuntimeTime()
      val releaseResolve = CompletableDeferred<Unit>()
      gateway.respond = { request ->
        val method = request.method
        when (method) {
          "exec.approval.resolve" -> {
            releaseResolve.await()
            throw rejected("INVALID_REQUEST", "approval rejected", "APPROVAL_ALREADY_RESOLVED")
          }

          "exec.approval.get" -> {
            legacyGet()
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      val resolve = gateway.captureRefresh { runtime.resolveExecApproval("approval-1", "allow-once") }
      gateway.request("exec.approval.resolve")
      // Replacing methods on the same endpoint makes the
      // already-resolved publish a no-op, leaving only the pending-write record.
      invokeReplaceGatewayMethods(runtime, legacyMethods)
      releaseResolve.complete(Unit)
      gateway.await { resolve.isCompleted }

      // The settled rejection must reconcile through current canonical state instead
      // of freezing until a perfectly timed manual refresh.
      gateway.await {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.resolvingDecision == null &&
            row.errorText == "The Gateway still shows this approval as pending. Review it before trying again."
        } == true
      }

      assertEquals(listOf("exec.approval.resolve", "exec.approval.get"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun terminalNoticeSurvivesRefreshUntilUserDismissal() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo losing"), approvalSummary(id = "approval-2", commandText = "echo retained")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        unifiedResolve(applied = false, status = "denied", decision = "deny")
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )

      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-2","createdAtMs":101,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            unifiedGet(status = "pending", decision = null, id = "approval-2")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }
      runtime.refreshExecApprovals()
      waitUntil { approvalRequests(gateway).map { it.method }.contains("approval.get") && !runtime.execApprovalInbox.value.refreshing }
      assertEquals(
        listOf("approval-2"),
        runtime.execApprovalInbox.value.approvals
          .map { it.id },
      )

      // A refresh must not wipe an unacknowledged losing outcome; only the user (or a
      // replacement terminal notice) clears the banner.
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )

      runtime.dismissExecApprovalsNotice(requireNotNull(runtime.execApprovalInbox.value.notice))
      assertNull(runtime.execApprovalInbox.value.notice)
    }

  @Test
  fun unrelatedApprovalWriteKeepsUnacknowledgedTerminalNotice() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo losing"), approvalSummary(id = "approval-2", commandText = "echo unrelated")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        if (method != "approval.resolve") {
          check(!isApprovalMethod(method)) { "unexpected approval method $method" }
          return@respond null
        }
        val request = rpc.params
        when (val id = request["id"]?.jsonPrimitive?.content) {
          "approval-1" -> {
            unifiedResolve(applied = false, status = "denied", decision = "deny")
          }

          "approval-2" -> {
            throw rejected("UNAVAILABLE", "resolve failed")
          }

          else -> {
            error("unexpected approval id $id")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )

      runtime.resolveExecApproval("approval-2", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals.singleOrNull()?.let { row ->
          row.id == "approval-2" &&
            row.resolvingDecision == null &&
            row.errorText == "Could not resolve approval. Refresh and try again."
        } == true
      }

      // Starting (and failing) a write for approval-2 must not clear the unacknowledged
      // losing outcome for approval-1; only the user or a replacement terminal clears it.
      assertEquals(
        "approval-1",
        runtime.execApprovalInbox.value.notice
          ?.approvalId,
      )
      assertEquals(
        "A prior response already denied this approval.",
        runtime.execApprovalInbox.value.notice
          ?.message,
      )
    }

  @Test
  fun staleDismissLeavesReplacementNoticeVisible() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary(commandText = "echo first"), approvalSummary(id = "approval-2", commandText = "echo second")))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "approval.resolve" -> unifiedResolve(applied = false, status = "denied", decision = "deny")

          // Readback for the approval-2 resolved event: this terminal-notice publisher
          // does not hold execApprovalsStateLock, the exact writer the atomic dismiss
          // must not race.
          "approval.get" -> unifiedGet(status = "denied", decision = "deny", id = "approval-2")

          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-2")
      }
      val staleNotice = requireNotNull(runtime.execApprovalInbox.value.notice)
      assertEquals("approval-1", staleNotice.approvalId)

      invokeApprovalEvent(runtime, "exec.approval.resolved", """{"id":"approval-2"}""")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val replacement = requireNotNull(runtime.execApprovalInbox.value.notice)
      assertEquals("approval-2", replacement.approvalId)

      // compareAndSet semantics: a close tap captured for the first notice must leave
      // the replacement untouched; only dismissing the rendered notice clears it.
      runtime.dismissExecApprovalsNotice(staleNotice)
      assertEquals(replacement, runtime.execApprovalInbox.value.notice)

      runtime.dismissExecApprovalsNotice(replacement)
      assertNull(runtime.execApprovalInbox.value.notice)
    }

  @Test
  fun staleDismissCannotClearStructurallyEqualReplacementNotice() =
    runBlocking {
      val gateway = createGateway(approvals = listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "approval.resolve" -> unifiedResolve(applied = false, status = "denied", decision = "deny")
          "approval.get" -> unifiedGet(status = "pending", decision = null)
          else -> if (isApprovalMethod(method)) error("unexpected method $method") else null
        }
      }

      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val staleNotice = requireNotNull(runtime.execApprovalInbox.value.notice)

      // The same approval id is re-requested and loses again: the replacement notice
      // carries identical id/message/warning but is a distinct publication.
      invokeApprovalEvent(runtime, "exec.approval.requested", """{"id":"approval-1"}""")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .map { it.id } == listOf("approval-1")
      }
      runtime.resolveExecApproval("approval-1", "allow-once")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }
      val replacement = requireNotNull(runtime.execApprovalInbox.value.notice)
      assertEquals(staleNotice.approvalId, replacement.approvalId)
      assertEquals(staleNotice.message, replacement.message)
      assertEquals(staleNotice.warning, replacement.warning)
      assertNotEquals(staleNotice, replacement)

      // A close tap captured for the first banner must not clear the equal-looking
      // replacement outcome the user has not acknowledged yet.
      runtime.dismissExecApprovalsNotice(staleNotice)
      assertEquals(replacement, runtime.execApprovalInbox.value.notice)

      runtime.dismissExecApprovalsNotice(replacement)
      assertNull(runtime.execApprovalInbox.value.notice)
    }

  @Test
  fun oldGatewayUsesOnlyShippedExecMethods() =
    runBlocking {
      val gateway = createGateway(legacyMethods)
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "exec.approval.get" -> {
            legacyGet()
          }

          "exec.approval.resolve" -> {
            """{"ok":true}"""
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.allowedDecisions == listOf("allow-once", "deny")
      }
      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(
        listOf("exec.approval.list", "exec.approval.get", "exec.approval.resolve"),
        approvalRequests(gateway).map { it.method },
      )
      assertFalse(approvalRequests(gateway).map { it.method }.any { it == "approval.get" || it == "approval.resolve" })
    }

  @Test
  fun partialCanonicalCatalogCannotMixWithLegacyApprovalMethods() =
    runBlocking {
      val mixedMethods = legacyMethods + "approval.get"
      val gateway = createGateway(mixedMethods)
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          else -> {
            if (isApprovalMethod(method)) error("an inconsistent hello must not select approval RPC $method") else null
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText ==
          "Could not load approval details. Refresh and try again."
      }
      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.let { row ->
            row.resolvingDecision == null && row.errorText == "Could not resolve approval. Refresh and try again."
          } == true
      }

      assertEquals(listOf("exec.approval.list"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun canonicalUnknownReadFailsClosedWithoutLegacyDowngrade() =
    runBlocking {
      val gateway = createGateway(allApprovalMethods)
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "exec.approval.list" -> {
            """[{"id":"approval-1","createdAtMs":100,"expiresAtMs":4000000000000}]"""
          }

          "approval.get" -> {
            throw rejected("INVALID_REQUEST", "unknown method: approval.get")
          }

          "exec.approval.get" -> {
            error("canonical hello must never downgrade")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      runtime.refreshExecApprovals()
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.errorText ==
          "Could not load approval details. Refresh and try again."
      }

      assertEquals(listOf("exec.approval.list", "approval.get"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun canonicalUnknownResolveFailsClosedWithoutLegacyDowngrade() =
    runBlocking {
      val gateway = createGateway(allApprovalMethods, listOf(approvalSummary()))
      val runtime = gateway.runtime
      gateway.respond = respond@{ rpc ->
        val method = rpc.method
        when (method) {
          "approval.resolve" -> {
            throw rejected("INVALID_REQUEST", "unknown method: approval.resolve")
          }

          "exec.approval.resolve" -> {
            error("canonical hello must never downgrade")
          }

          else -> {
            if (isApprovalMethod(method)) error("unexpected method $method") else null
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .singleOrNull()
          ?.let { row ->
            row.resolvingDecision == null && row.errorText == "Could not resolve approval. Refresh and try again."
          } == true
      }

      assertEquals(listOf("approval.resolve"), approvalRequests(gateway).map { it.method })
    }

  @Test
  fun staleCanonicalRejectionFromRetiredSocketCannotAffectReplacementCatalog() =
    runBlocking {
      val runtime = approvalRuntime()
      val firstResolveStarted = CompletableDeferred<Unit>()
      val releaseFirstResolve = CompletableDeferred<Unit>()
      val methods = mutableListOf<String>()
      var unifiedResolveCalls = 0
      runtime.gatewayDataRequestOverrideForTests = { _, method, _ ->
        methods += method
        when (method) {
          "approval.resolve" -> {
            unifiedResolveCalls += 1
            if (unifiedResolveCalls == 1) {
              firstResolveStarted.complete(Unit)
              releaseFirstResolve.await()
              throw rejected("INVALID_REQUEST", "unknown method: approval.resolve")
            }
            unifiedResolve(applied = true, status = "denied", decision = "deny")
          }

          "exec.approval.resolve" -> {
            error("stale rejection must not trigger legacy fallback")
          }

          else -> {
            error("unexpected method $method")
          }
        }
      }

      runtime.resolveExecApproval("approval-1", "deny")
      withTimeout(2_000) { firstResolveStarted.await() }

      invokeClearOperatorState(runtime, retirePendingRuns = false)
      seedConnectedRuntime(runtime, unifiedMethods)
      seedApproval(runtime)
      releaseFirstResolve.complete(Unit)
      delay(100)

      runtime.resolveExecApproval("approval-1", "deny")
      waitUntil {
        runtime.execApprovalInbox.value.approvals
          .isEmpty()
      }

      assertEquals(listOf("approval.resolve", "approval.resolve"), methods)
    }

  private fun isApprovalMethod(method: String): Boolean = method.startsWith("approval.") || ".approval." in method

  private fun approvalRequests(gateway: NodeRuntimeGatewayTestFixture): List<GatewayWireRequest> = gateway.requests.filter { isApprovalMethod(it.method) }

  private suspend fun createGateway(
    methods: Set<String> = unifiedMethods,
    approvals: List<GatewayExecApprovalSummary> = emptyList(),
  ): NodeRuntimeGatewayTestFixture {
    val runtime = createTestRuntime()
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    gateways += gateway
    runtimes.remove(runtime)
    gateway.respond = { request -> if (request.method.endsWith(".approval.list")) "[]" else null }
    gateway.connect(methods = methods + "agents.list")
    gateway.request("exec.approval.list")
    gateway.await { !runtime.execApprovalInbox.value.refreshing }
    gateway.awaitWire()
    gateway.requests.clear()
    seedApprovals(runtime, approvals)
    return gateway
  }

  private fun createTestRuntime(): NodeRuntime {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.approval.runtime.test.${UUID.randomUUID()}",
        android.content.Context.MODE_PRIVATE,
      )
    return NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs)).also(runtimes::add)
  }

  private fun connectedRuntime(methods: Set<String> = unifiedMethods): NodeRuntime = createTestRuntime().also { seedConnectedRuntime(it, methods) }

  private fun approvalRuntime(
    methods: Set<String> = unifiedMethods,
    approvals: List<GatewayExecApprovalSummary> = listOf(approvalSummary()),
  ): NodeRuntime = connectedRuntime(methods).also { seedApprovals(it, approvals) }

  private fun twoApprovalRuntime(
    firstCommand: String,
    secondCommand: String,
    methods: Set<String> = unifiedMethods,
    firstId: String = "approval-1",
    secondId: String = "approval-2",
  ): NodeRuntime =
    approvalRuntime(
      methods,
      listOf(
        approvalSummary(id = firstId, commandText = firstCommand),
        approvalSummary(id = secondId, commandText = secondCommand),
      ),
    )

  private fun seedConnectedRuntime(
    runtime: NodeRuntime,
    methods: Set<String>,
  ) {
    writeField(runtime, "connectedEndpoint", GatewayEndpoint.manual("127.0.0.1", 18789))
    writeField(runtime, "operatorConnected", true)
    invokeReplaceGatewayMethods(runtime, methods)
  }

  private fun seedApproval(runtime: NodeRuntime) {
    seedApprovals(runtime, listOf(approvalSummary()))
  }

  private fun seedApprovals(
    runtime: NodeRuntime,
    approvals: List<GatewayExecApprovalSummary>,
  ) {
    readField<MutableStateFlow<GatewayExecApprovalInboxState>>(runtime, "mutableExecApprovalInbox").value =
      runtime.execApprovalInbox.value.copy(approvals = approvals)
  }

  private fun approvalSummary(
    id: String = "approval-1",
    commandText: String = "echo ok",
  ): GatewayExecApprovalSummary =
    GatewayExecApprovalSummary(
      id = id,
      commandText = verbatimText(commandText),
      commandPreview = "echo",
      warningText = null,
      allowedDecisions = listOf("allow-once", "allow-always", "deny"),
      host = "gateway",
      nodeId = null,
      agentId = "main",
      createdAtMs = 100,
      expiresAtMs = 4_000_000_000_000,
    )

  private suspend fun waitUntil(condition: () -> Boolean) {
    // Generous ceiling for loaded CI runners; passing tests exit on first poll.
    withTimeout(10_000) {
      while (!condition()) delay(10)
    }
  }

  private fun invokeApprovalEvent(
    runtime: NodeRuntime,
    event: String,
    payloadJson: String,
  ) {
    runtime.javaClass
      .getDeclaredMethod("handleExecApprovalGatewayEvent", String::class.java, String::class.java)
      .apply { isAccessible = true }
      .invoke(runtime, event, payloadJson)
  }

  private fun invokeClearOperatorState(
    runtime: NodeRuntime,
    retirePendingRuns: Boolean,
  ) {
    runtime.javaClass
      .getDeclaredMethod("clearOperatorGatewayState", java.lang.Boolean.TYPE)
      .apply { isAccessible = true }
      .invoke(runtime, retirePendingRuns)
    writeField(runtime, "operatorConnected", false)
  }

  private fun invokeReplaceGatewayMethods(
    runtime: NodeRuntime,
    methods: Set<String>,
  ) {
    runtime.javaClass
      .getDeclaredMethod("replaceGatewayMethods", Set::class.java, java.lang.Boolean.TYPE)
      .apply { isAccessible = true }
      .invoke(runtime, methods, true)
  }

  private fun writeField(
    target: Any,
    name: String,
    value: Any?,
  ) {
    findTestField(target, name).set(target, value)
  }

  private fun <T> readField(
    target: Any,
    name: String,
  ): T {
    @Suppress("UNCHECKED_CAST")
    return findTestField(target, name).get(target) as T
  }

  private fun unifiedResolve(
    applied: Boolean,
    status: String,
    decision: String?,
    id: String = "approval-1",
  ): String = """{"applied":$applied,"approval":${approval(status, decision, id)}}"""

  private fun unifiedGet(
    status: String,
    decision: String?,
    id: String = "approval-1",
  ): String = """{"approval":${approval(status, decision, id)}}"""

  private fun approval(
    status: String,
    decision: String?,
    id: String,
  ): String {
    val terminalFields =
      if (status == "pending") {
        ""
      } else {
        val reason = if (status == "expired") "timeout" else "user"
        val decisionField = decision?.let { ",\"decision\":\"$it\"" }.orEmpty()
        ",\"resolvedAtMs\":150,\"reason\":\"$reason\"$decisionField"
      }
    return """
      {
        "id":${JsonPrimitive(id)},
        "urlPath":"/approve/approval-1",
        "status":"$status",
        "createdAtMs":100,
        "expiresAtMs":4000000000000,
        "presentation":{
          "kind":"exec",
          "commandText":"echo ok",
          "commandPreview":"echo",
          "warningText":null,
          "host":"gateway",
          "nodeId":null,
          "agentId":"main",
          "allowedDecisions":["allow-once","allow-always","deny"]
        }$terminalFields
      }
      """.trimIndent()
  }

  private fun legacyGet(): String =
    """
    {
      "id":"approval-1",
      "commandText":"echo ok",
      "commandPreview":"echo",
      "allowedDecisions":["allow-once","deny"],
      "host":"gateway",
      "nodeId":null,
      "agentId":"main",
      "expiresAtMs":4000000000000
    }
    """.trimIndent()

  private fun gatewayErrorDetails(reason: String): GatewayErrorDetails =
    GatewayErrorDetails(
      code = null,
      canRetryWithDeviceToken = false,
      recommendedNextStep = null,
      reason = reason,
    )

  private fun rejected(
    code: String,
    message: String,
    reason: String? = null,
  ): GatewayRequestRejected = GatewayRequestRejected(ErrorShape(code, message, reason?.let(::gatewayErrorDetails)))

  private val unifiedMethods = setOf("approval.get", "approval.resolve", "exec.approval.list")
  private val legacyMethods = setOf("exec.approval.list", "exec.approval.get", "exec.approval.resolve")
  private val allApprovalMethods = unifiedMethods + legacyMethods
}
