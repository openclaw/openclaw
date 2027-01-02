package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.i18n.nativeText
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CronRuntimeGuardTest {
  private val runtimes = mutableListOf<NodeRuntime>()
  private var gatewayForCleanup: NodeRuntimeGatewayTestFixture? = null

  @After
  fun closeRuntimes() {
    runBlocking { gatewayForCleanup?.close() }
    runtimes.filterNot { it === gatewayForCleanup?.runtime }.forEach(::closeNodeRuntimeTestFixture)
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
  fun nonAdminConnectionRejectsMutationBeforeGatewayRequest() {
    val runtime = createTestRuntime()
    seedConnectedRuntime(runtime)

    runtime.runCronJob("job-1")

    assertEquals(
      GatewayCronActionState.Notice(
        id = "job-1",
        message = nativeText("Cron changes require operator.admin access."),
        kind = GatewayCronNoticeKind.Error,
      ),
      runtime.cronActionState.value,
    )
  }

  @Test
  fun activeCronActionSerializesLaterMutationCalls() =
    runBlocking {
      val runtime = createTestRuntime()
      seedConnectedRuntime(runtime)
      readField<MutableStateFlow<List<String>>>(runtime, "_operatorScopes").value =
        listOf("operator.admin")
      withTimeout(2_000) {
        while (!runtime.operatorAdminScopeAvailable.value) delay(10)
      }
      val actionMutex = readField<Mutex>(runtime, "cronActionMutex")
      actionMutex.lock()
      try {
        runtime.runCronJob("job-1")
        runtime.setCronJobEnabled(id = "job-1", enabled = false, configRevision = null)
        delay(50)

        assertEquals(
          GatewayCronActionState.Notice(
            id = "job-1",
            message = nativeText("Another cron action is still finishing."),
            kind = GatewayCronNoticeKind.Warning,
          ),
          runtime.cronActionState.value,
        )
      } finally {
        actionMutex.unlock()
      }
    }

  @Test
  fun completedDeleteDoesNotClearNewerJobSelection() {
    val runtime = createTestRuntime()
    val detailState = readField<MutableStateFlow<GatewayCronJobDetailState>>(runtime, "_cronJobDetailState")
    val historyState = readField<MutableStateFlow<GatewayCronRunHistoryState>>(runtime, "_cronRunHistoryState")
    requireNotNull(readField<CronJobDetailRequestGuard>(runtime, "cronJobDetailRequestGuard").begin("job-b"))
    requireNotNull(readField<CronJobDetailRequestGuard>(runtime, "cronRunHistoryRequestGuard").begin("job-b"))
    detailState.value = GatewayCronJobDetailState.Loading("job-b")
    historyState.value = GatewayCronRunHistoryState.Loading("job-b")

    invokeStringMethod(runtime, "clearDeletedCronSelection", "job-a")

    assertEquals(GatewayCronJobDetailState.Loading("job-b"), detailState.value)
    assertEquals(GatewayCronRunHistoryState.Loading("job-b"), historyState.value)

    invokeStringMethod(runtime, "clearDeletedCronSelection", "job-b")

    assertEquals(GatewayCronJobDetailState.Idle, detailState.value)
    assertEquals(GatewayCronRunHistoryState.Idle, historyState.value)
  }

  @Test
  fun detailDisposalRetainsNoticeUntilExplicitJobDismissal() {
    val runtime = createTestRuntime()
    val actionState = readField<MutableStateFlow<GatewayCronActionState>>(runtime, "_cronActionState")
    val notice =
      GatewayCronActionState.Notice(
        id = "job-a",
        message = nativeText("Automation updated."),
        kind = GatewayCronNoticeKind.Success,
      )
    actionState.value = notice

    runtime.clearCronJobDetail()
    assertEquals(notice, actionState.value)
    runtime.dismissCronActionNotice("job-b")
    assertEquals(notice, actionState.value)
    runtime.dismissCronActionNotice("job-a")
    assertEquals(GatewayCronActionState.Idle, actionState.value)
  }

  @Test
  fun pendingCronRunSurvivesReconnectButClearsWhenGatewayScopeRetires() {
    val runtime = createTestRuntime()
    val registry = readField<PendingCronRunRegistry>(runtime, "pendingCronRunRegistry")
    val pending = readField<MutableStateFlow<Set<String>>>(runtime, "_pendingCronRunJobIds")
    assertEquals(true, registry.begin("job-1", "run-1") { pending.value = it })

    invokeBooleanMethod(runtime, "clearOperatorGatewayState", false)
    assertEquals(setOf("job-1"), pending.value)

    invokeBooleanMethod(runtime, "clearOperatorGatewayState", true)
    assertEquals(emptySet<String>(), pending.value)
  }

  @Test
  fun refreshCronJobsLoadsEveryGatewayPage() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { wire ->
        when (wire.method) {
          "cron.status" -> {
            """{"enabled":true,"jobs":201}"""
          }

          "cron.list" -> {
            val request = wire.params
            val offset =
              request
                .getValue("offset")
                .jsonPrimitive.content
                .toInt()
            assertEquals(
              200,
              request
                .getValue("limit")
                .jsonPrimitive.content
                .toInt(),
            )
            assertEquals("name", request.getValue("sortBy").jsonPrimitive.content)
            val jobs =
              if (offset == 0) {
                (0 until 200).joinToString(",") { cronJobSummaryJson(it) }
              } else {
                cronJobSummaryJson(200)
              }
            val hasMore = offset == 0
            val nextOffset = if (hasMore) "200" else "null"
            """{"jobs":[$jobs],"snapshotRevision":"rev-1","total":201,"offset":$offset,"limit":200,"hasMore":$hasMore,"nextOffset":$nextOffset}"""
          }

          else -> {
            null
          }
        }
      }

      runtime.refreshCronJobs()
      gateway.await { runtime.cronJobs.value.size == 201 || runtime.cronErrorText.value != null }

      assertEquals(null, runtime.cronErrorText.value)
      assertEquals(201, runtime.cronJobs.value.size)
      assertEquals(
        "job-200",
        runtime.cronJobs.value
          .first()
          .id,
      )
      assertEquals(listOf(0, 200), requestedOffsets(gateway))
    }

  @Test
  fun refreshCronJobsLoadsLegacyGatewayPagesWithoutSnapshotRevision() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { wire ->
        when (wire.method) {
          "cron.status" -> {
            """{"enabled":true,"jobs":201}"""
          }

          "cron.list" -> {
            val request = wire.params
            val offset =
              request
                .getValue("offset")
                .jsonPrimitive.content
                .toInt()
            val jobs =
              if (offset == 0) {
                (0 until 200).joinToString(",") { cronJobSummaryJson(it) }
              } else {
                cronJobSummaryJson(200)
              }
            val hasMore = offset == 0
            val nextOffset = if (hasMore) "200" else "null"
            """{"jobs":[$jobs],"total":201,"offset":$offset,"limit":200,"hasMore":$hasMore,"nextOffset":$nextOffset}"""
          }

          else -> {
            null
          }
        }
      }

      runtime.refreshCronJobs()
      gateway.await { runtime.cronJobs.value.size == 201 || runtime.cronErrorText.value != null }

      assertEquals(null, runtime.cronErrorText.value)
      assertEquals(201, runtime.cronJobs.value.size)
      assertEquals(listOf(0, 200), requestedOffsets(gateway))
      assertEquals(listOf("false", "false"), requestedDeliveryPreviews(gateway))
    }

  @Test
  fun refreshCronJobsLoadsFromGatewayWithoutDeliveryPreviewOption() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { wire ->
        when (wire.method) {
          "cron.status" -> {
            """{"enabled":true,"jobs":1}"""
          }

          "cron.list" -> {
            if ("includeDeliveryPreviews" in wire.params) {
              throw GatewayRequestRejected(
                ErrorShape(
                  "INVALID_REQUEST",
                  "invalid cron.list params: at root: unexpected property 'includeDeliveryPreviews'",
                ),
              )
            }
            """{"jobs":[${cronJobSummaryJson(1)}],"total":1,"offset":0,"limit":200,"hasMore":false,"nextOffset":null}"""
          }

          else -> {
            null
          }
        }
      }

      runtime.refreshCronJobs()
      gateway.await { runtime.cronJobs.value.size == 1 || runtime.cronErrorText.value != null }

      assertEquals(null, runtime.cronErrorText.value)
      assertEquals(1, runtime.cronJobs.value.size)
      assertEquals(listOf("false", null), requestedDeliveryPreviews(gateway))
    }

  @Test
  fun deleteRemovesOnlyTheReviewedRevisionOnGatewaysWithoutRevisionSupport() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      var revision = "sha256:edited"
      gateway.respond = { wire ->
        when (wire.method) {
          "cron.get" -> {
            """{"id":"job-1","name":"Daily report","enabled":true,"createdAtMs":1,"updatedAtMs":2,"configRevision":"$revision","schedule":{"kind":"every","everyMs":60000},"sessionTarget":"isolated","wakeMode":"now","payload":{"kind":"agentTurn","message":"Run"},"state":{}}"""
          }

          "cron.remove" -> {
            if ("expectedConfigRevision" in wire.params) {
              throw GatewayRequestRejected(
                ErrorShape("INVALID_REQUEST", "invalid cron.remove params: at root: unexpected property 'expectedConfigRevision'"),
              )
            }
            """{"ok":true,"removed":true}"""
          }

          else -> {
            null
          }
        }
      }
      gateway.await { runtime.operatorAdminScopeAvailable.value }

      runtime.deleteCronJob("job-1", "sha256:reviewed")
      gateway.await { runtime.cronActionState.value is GatewayCronActionState.Notice }
      assertEquals(0, gateway.requests.count { it.method == "cron.remove" })

      revision = "sha256:reviewed"
      runtime.deleteCronJob("job-1", "sha256:reviewed")
      gateway.await { (runtime.cronActionState.value as? GatewayCronActionState.Notice)?.deleted == true }
      val removals = gateway.requests.filter { it.method == "cron.remove" }
      assertEquals(listOf("job-1", "job-1"), removals.map { it.params["id"]?.jsonPrimitive?.content })
      assertEquals(listOf("sha256:reviewed", null), removals.map { it.params["expectedConfigRevision"]?.jsonPrimitive?.content })
    }

  @Test
  fun refreshCronJobsAcceptsChangesBetweenPagesWithoutRetrying() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      gateway.respond = { wire ->
        when (wire.method) {
          "cron.status" -> {
            """{"enabled":true,"jobs":201}"""
          }

          "cron.list" -> {
            val request = wire.params
            val offset =
              request
                .getValue("offset")
                .jsonPrimitive.content
                .toInt()
            when (offset) {
              0 -> {
                val jobs = (0 until 200).joinToString(",") { cronJobSummaryJson(it) }
                """{"jobs":[$jobs],"snapshotRevision":"rev-1","total":201,"offset":0,"limit":200,"hasMore":true,"nextOffset":200}"""
              }

              else -> {
                """{"jobs":[${cronJobSummaryJson(999)}],"snapshotRevision":"rev-2","total":201,"offset":200,"limit":200,"hasMore":false,"nextOffset":null}"""
              }
            }
          }

          else -> {
            null
          }
        }
      }

      runtime.refreshCronJobs()
      gateway.await { runtime.cronJobs.value.size == 201 || runtime.cronErrorText.value != null }

      assertEquals(null, runtime.cronErrorText.value)
      assertEquals(201, runtime.cronJobs.value.size)
      assertEquals(listOf(0, 200), requestedOffsets(gateway))
      assertEquals(true, runtime.cronJobs.value.any { it.id == "job-999" })
    }

  @Test
  fun runningStateBlocksMutationAfterMutexRelease() =
    runBlocking {
      val runtime = createTestRuntime()
      seedConnectedRuntime(runtime)
      readField<MutableStateFlow<List<String>>>(runtime, "_operatorScopes").value =
        listOf("operator.admin")
      withTimeout(2_000) {
        while (!runtime.operatorAdminScopeAvailable.value) delay(10)
      }
      val running = GatewayCronActionState.Running(id = "job-1", action = GatewayCronAction.Save)
      readField<MutableStateFlow<GatewayCronActionState>>(runtime, "_cronActionState").value = running

      runtime.runCronJob("job-1")
      delay(50)

      assertEquals(running, runtime.cronActionState.value)
    }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture =
    NodeRuntimeGatewayTestFixture(createTestRuntime()).also {
      gatewayForCleanup = it
      it.connect(methods = setOf("agents.list", "cron.status", "cron.list"))
    }

  private fun requestedOffsets(gateway: NodeRuntimeGatewayTestFixture): List<Int> =
    gateway.requests.filter { it.method == "cron.list" }.map {
      it.params
        .getValue("offset")
        .jsonPrimitive.content
        .toInt()
    }

  private fun requestedDeliveryPreviews(gateway: NodeRuntimeGatewayTestFixture): List<String?> =
    gateway.requests.filter { it.method == "cron.list" }.map {
      it.params["includeDeliveryPreviews"]?.jsonPrimitive?.content
    }

  private fun createTestRuntime(): NodeRuntime {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.cron.guard.test.${UUID.randomUUID()}",
        android.content.Context.MODE_PRIVATE,
      )
    return NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs)).also(runtimes::add)
  }

  private fun seedConnectedRuntime(runtime: NodeRuntime) {
    writeField(runtime, "connectedEndpoint", GatewayEndpoint.manual("127.0.0.1", 18789))
    writeField(runtime, "operatorConnected", true)
  }

  private fun cronJobSummaryJson(index: Int): String {
    val nextRunAtMs = if (index == 200) 0 else index + 1
    return """{"id":"job-$index","name":"Job $index","enabled":true,"schedule":{"kind":"every","everyMs":60000},"payload":{"kind":"systemEvent","text":"Run"},"state":{"nextRunAtMs":$nextRunAtMs}}"""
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

  private fun invokeStringMethod(
    target: Any,
    name: String,
    value: String,
  ) {
    target.javaClass
      .getDeclaredMethod(name, String::class.java)
      .apply { isAccessible = true }
      .invoke(target, value)
  }

  private fun invokeBooleanMethod(
    target: Any,
    name: String,
    value: Boolean,
  ) {
    target.javaClass
      .getDeclaredMethod(name, java.lang.Boolean.TYPE)
      .apply { isAccessible = true }
      .invoke(target, value)
  }
}
