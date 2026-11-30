package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.RpcResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class ClawHubSkillRuntimeTest {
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
  fun installResultsPreserveGatewayMessagesAndAuditWarnings() =
    runBlocking {
      val success =
        RpcResult(
          ok = true,
          payloadJson = """{"message":"Installed @alice/alpha.","warning":"  ClawHub audit details.\n "}""",
          error = null,
        )
      val rejections =
        listOf("Blocked by ClawHub.", "Security verification unavailable.").map { message ->
          RpcResult(
            ok = false,
            payloadJson = null,
            error =
              ErrorShape(
                code = "UNAVAILABLE",
                message = message,
                details =
                  GatewayErrorDetails(
                    code = null,
                    canRetryWithDeviceToken = false,
                    recommendedNextStep = null,
                    clawhubWarning = "  ClawHub audit details.\n ",
                  ),
              ),
          )
        }

      for (result in listOf(success) + rejections) {
        val gateway = createGateway()
        val runtime = gateway.runtime
        val requests = mutableListOf<String?>()
        gateway.respond = { request ->
          when (request.method) {
            "skills.install" -> {
              requests += request.params.toString()
              result.error?.let { throw GatewayRequestRejected(it) }
              checkNotNull(result.payloadJson)
            }

            "skills.status" -> {
              skillsStatus(installed = false)
            }

            else -> {
              null
            }
          }
        }

        try {
          val install = runtime.installClawHubSkill("@alice/alpha", version = "1.2.3") ?: error("install job missing")
          gateway.await { install.isCompleted }
          install.join()

          assertEquals(
            Json.parseToJsonElement("""{"source":"clawhub","slug":"@alice/alpha","version":"1.2.3","timeoutMs":120000}"""),
            Json.parseToJsonElement(checkNotNull(requests.single())),
          )
          val state = runtime.clawHubSkillSearchState.value
          if (result.ok) {
            assertEquals("Installed @alice/alpha.\n\nClawHub audit details.", state.messageText)
            assertNull(state.errorText)
          } else {
            assertEquals("${result.error?.message}\n\nClawHub audit details.", state.errorText)
            assertNull(state.messageText)
          }
          assertTrue(state.installingSlugs.isEmpty())
        } finally {
          runtime.disconnect()
        }
      }
    }

  @Test
  fun unknownInstallOutcomeAllowsSafeExactRetryAndConfirmsProvenance() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val installCalls = AtomicInteger()
      var installed = false
      val expectedDeadlineMs = 125_000L
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        when (request.method) {
          "skills.install" -> {
            installCalls.incrementAndGet()
            CompletableDeferred<String>().await()
          }

          "skills.status" -> {
            skillsStatus(installed)
          }

          else -> {
            null
          }
        }
      }

      repeat(3) { attempt ->
        installed = attempt == 2
        val install = runtime.installClawHubSkill("registry-slug", version = "1.2.3") ?: error("install job missing")
        gateway.request("skills.install")
        val readbacks = gateway.requests.count { it.method == "skills.status" }
        gateway.clock.advanceTimeBy(expectedDeadlineMs - 1)
        gateway.clock.runCurrent()
        gateway.awaitWire()
        assertEquals("readback must not start before the install deadline", readbacks, gateway.requests.count { it.method == "skills.status" })
        assertFalse("install must retain its full request deadline", install.isCompleted)
        gateway.clock.advanceTimeBy(1)
        gateway.await { install.isCompleted }
        install.join()
        assertEquals(
          attempt != 2,
          runtime.clawHubSkillSearchState.value.errorText
            .orEmpty()
            .contains("result for registry-slug is unknown"),
        )
      }

      assertEquals(3, installCalls.get())
      assertFalse(
        runtime.clawHubSkillSearchState.value.errorText
          .orEmpty()
          .contains("unknown"),
      )
      assertEquals("Installed registry-slug.", runtime.clawHubSkillSearchState.value.messageText)
    }

  @Test
  fun installReadbackSurvivesNewerSkillsRefresh() =
    runBlocking {
      val outcomes =
        listOf(
          GatewayRequestOutcomeUnknown("response lost"),
          GatewayRequestRejected(
            ErrorShape(code = "UNAVAILABLE", message = "Install still running", details = null),
          ),
          null,
        )
      for (outcome in outcomes) {
        val gateway = createGateway()
        val runtime = gateway.runtime
        gateway.controlRuntimeTime()
        val installCalls = AtomicInteger()
        val statusRequests = Channel<CompletableDeferred<String>>(Channel.UNLIMITED)
        gateway.respond = { request ->
          when (request.method) {
            "skills.install" -> {
              installCalls.incrementAndGet()
              if (outcome is GatewayRequestOutcomeUnknown) CompletableDeferred<String>().await()
              outcome?.let { throw it }
              """{"message":"Installed registry-slug."}"""
            }

            "skills.status" -> {
              val response = CompletableDeferred<String>()
              statusRequests.send(response)
              response.await()
            }

            else -> {
              null
            }
          }
        }

        val install = runtime.installClawHubSkill("registry-slug", version = "1.2.3") ?: error("install job missing")
        gateway.request("skills.install")
        if (outcome is GatewayRequestOutcomeUnknown) gateway.clock.advanceTimeBy(CLAWHUB_INSTALL_REQUEST_TIMEOUT_MS)
        gateway.request("skills.status")
        val readback = withTimeout(2_000) { statusRequests.receive() }
        val newerRefresh = gateway.captureRefresh { runtime.refreshSkills() }
        gateway.request("skills.status")
        val newerResponse = withTimeout(2_000) { statusRequests.receive() }
        try {
          newerResponse.complete(skillsStatus(installed = false))
          gateway.await { newerRefresh.isCompleted }
          newerRefresh.join()
          readback.complete(skillsStatus(installed = true))
          gateway.await { install.isCompleted }
          install.join()

          assertEquals("Installed registry-slug.", runtime.clawHubSkillSearchState.value.messageText)
          assertNull(runtime.clawHubSkillSearchState.value.errorText)
          assertTrue(
            checkNotNull(runtime.skillsState.value.summary)
              .isEmpty(),
          )
          assertEquals(1, installCalls.get())
        } finally {
          readback.complete("{}")
          newerResponse.complete("{}")
          statusRequests.close()
        }
      }
    }

  @Test
  fun staleGatewayCannotClaimAnInstallAfterGatewaySwitch() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val installCalls = AtomicInteger()
      gateway.controlRuntimeTime()
      gateway.respond = { request ->
        if (request.method == "skills.install") {
          installCalls.incrementAndGet()
          error("stale gateway request must not run")
        }
        null
      }
      val installMutex = readField<Mutex>(runtime, "clawHubSkillInstallMutex")
      installMutex.lock()

      val installJob = runtime.installClawHubSkill("registry-slug", version = "1.2.3") ?: error("install job missing")
      gateway.clock.runCurrent()
      assertFalse("install must reach the held claim mutex", installJob.isCompleted)
      writeField(runtime, "connectedEndpoint", GatewayEndpoint.manual("127.0.0.2", 18789))
      writeField(runtime, "gatewayDataGeneration", readField<Long>(runtime, "gatewayDataGeneration") + 1)
      readField<MutableStateFlow<GatewayClawHubSkillSearchState>>(runtime, "_clawHubSkillSearchState").value =
        GatewayClawHubSkillSearchState()
      installMutex.unlock()

      gateway.await { installJob.isCompleted }
      installJob.join()
      assertTrue(
        runtime.clawHubSkillSearchState.value.installingSlugs
          .isEmpty(),
      )
      assertEquals(0, installCalls.get())
    }

  private fun skillsStatus(installed: Boolean): String =
    if (!installed) {
      """{"managedSkillsDir":"/tmp/skills","skills":[]}"""
    } else {
      """{"managedSkillsDir":"/tmp/skills","skills":[{"skillKey":"custom-frontmatter-key","name":"Installed skill","source":"openclaw-managed","disabled":false,"eligible":true,"blockedByAllowlist":false,"blockedByAgentFilter":false,"bundled":false,"clawhub":{"status":"linked","valid":true,"slug":"registry-slug","installedVersion":"1.2.3"}}]}"""
    }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val securePrefs =
      app.getSharedPreferences(
        "openclaw.node.secure.test.${UUID.randomUUID()}",
        android.content.Context.MODE_PRIVATE,
      )
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = securePrefs))
    return NodeRuntimeGatewayTestFixture(runtime).also {
      gateways += it
      it.connect(methods = CLAWHUB_SKILL_GATEWAY_METHODS + setOf("agents.list", "skills.status"))
      it.await { runtime.operatorAdminScopeAvailable.value && runtime.clawHubSkillMethodsAvailable.value }
    }
  }

  private fun writeField(
    target: Any,
    name: String,
    value: Any?,
  ) {
    findTestField(target, name).set(target, value)
  }

  @Suppress("UNCHECKED_CAST")
  private fun <T> readField(
    target: Any,
    name: String,
  ): T = findTestField(target, name).get(target) as T
}
