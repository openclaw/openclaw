package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayErrorDetails
import ai.openclaw.app.gateway.GatewayRequestRejected
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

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
  fun installReceiptsKeepTheReviewedReleaseAndItsAudit() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      var reply: () -> String = { error("not installed yet") }
      gateway.respond = { request ->
        when (request.method) {
          "skills.detail" -> """{"selectedRelease":{"version":"1.2.3"},"owner":{"handle":"alice"}}"""
          "skills.install" -> reply()
          "skills.status" -> skillsStatus(installed = false)
          else -> null
        }
      }
      val rejected = { trustCode: String? ->
        throw GatewayRequestRejected(
          ErrorShape(
            code = "UNAVAILABLE",
            message = "Install refused",
            details = GatewayErrorDetails(code = null, canRetryWithDeviceToken = false, recommendedNextStep = null, clawhubWarning = "Audit details.", clawhubTrustCode = trustCode),
          ),
        )
      }
      val outcomes =
        listOf<Pair<() -> String, GatewayClawHubReleaseStage>>(
          { rejected("clawhub_security_unavailable") } to GatewayClawHubReleaseStage.Unverified("Audit details."),
          { rejected(null) } to GatewayClawHubReleaseStage.Failed("Install refused\n\nAudit details."),
          { """{"message":"Installed","version":"1.2.3","warning":"Audit details."}""" } to GatewayClawHubReleaseStage.Installed("Audit details."),
        )

      review(gateway)
      for ((response, stage) in outcomes) {
        reply = response
        install(gateway)
        assertEquals(stage, release(runtime)?.stage)
      }

      assertEquals(
        Json.parseToJsonElement("""{"agentId":"main","source":"clawhub","slug":"@alice/registry-slug","version":"1.2.3","timeoutMs":120000}"""),
        gateway.requests
          .filter { it.method == "skills.install" }
          .map { it.params }
          .distinct()
          .single(),
      )
      assertNull("an installed release must not be claimed again", runtime.installClawHubRelease(REFERENCE))
    }

  @Test
  fun lostInstallResponseIsSettledByTheNextInstalledListBeforeAnotherTry() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      var installed = false
      gateway.respond = { request ->
        when (request.method) {
          "skills.detail" -> """{"selectedRelease":{"version":"1.2.3"},"owner":{"handle":"alice"}}"""
          "skills.install" -> CompletableDeferred<String>().await()
          "skills.status" -> skillsStatus(installed)
          else -> null
        }
      }
      review(gateway)
      gateway.controlRuntimeTime()

      repeat(2) { attempt ->
        val install = runtime.installClawHubRelease(REFERENCE) ?: error("install job missing")
        assertNull("a second tap must not start another install", runtime.installClawHubRelease(REFERENCE))
        gateway.request("skills.install")
        gateway.clock.advanceTimeBy(CLAWHUB_INSTALL_REQUEST_TIMEOUT_MS - 1)
        gateway.clock.runCurrent()
        assertFalse("install must retain its full request deadline", install.isCompleted)
        gateway.clock.advanceTimeBy(1)
        gateway.await { install.isCompleted }
        assertEquals(GatewayClawHubReleaseStage.Unknown, release(runtime)?.stage)
        assertNull("an unconfirmed install must be checked before another try", runtime.installClawHubRelease(REFERENCE))

        installed = attempt == 1
        val refresh = gateway.captureRefresh { runtime.refreshSkills() }
        gateway.await { refresh.isCompleted }
        assertEquals(if (installed) GatewayClawHubReleaseStage.Installed(null) else GatewayClawHubReleaseStage.Ready, release(runtime)?.stage)
      }
      assertEquals(2, gateway.requests.count { it.method == "skills.install" })
    }

  @Test
  fun leavingTheGatewayRetiresItsReviewedRelease() =
    runBlocking {
      val gateway = createGateway()
      val other = gateway.addGateway()
      gateway.respond = { request ->
        when (request.method) {
          "skills.detail" -> """{"selectedRelease":{"version":"1.2.3"},"owner":{"handle":"alice"}}"""
          "skills.install" -> error("a release reviewed on another Gateway must not install")
          else -> null
        }
      }
      review(gateway)

      gateway.connect(methods = CLAWHUB_SKILL_GATEWAY_METHODS + setOf("agents.list", "skills.status"), endpoint = other)

      assertNull(gateway.runtime.clawHubSkillSearchState.value.openRelease)
      assertNull(gateway.runtime.installClawHubRelease(REFERENCE))
    }

  private suspend fun review(gateway: NodeRuntimeGatewayTestFixture) {
    gateway.runtime.openClawHubRelease(
      GatewayClawHubSkillSummary("registry-slug", REFERENCE, null, null, "Registry skill", null, "1.0.0"),
    )
    gateway.await { release(gateway.runtime)?.stage == GatewayClawHubReleaseStage.Ready }
  }

  private suspend fun install(gateway: NodeRuntimeGatewayTestFixture) {
    val job = gateway.runtime.installClawHubRelease(REFERENCE) ?: error("install job missing")
    gateway.await { job.isCompleted }
  }

  private fun release(runtime: NodeRuntime) = runtime.clawHubSkillSearchState.value.releases[REFERENCE]

  private fun skillsStatus(installed: Boolean): String =
    if (!installed) {
      """{"managedSkillsDir":"/tmp/skills","skills":[]}"""
    } else {
      """{"managedSkillsDir":"/tmp/skills","skills":[{"skillKey":"custom-frontmatter-key","name":"Installed skill","source":"openclaw-managed","disabled":false,"eligible":true,"blockedByAllowlist":false,"blockedByAgentFilter":false,"bundled":false,"clawhub":{"status":"linked","valid":true,"slug":"registry-slug","ownerHandle":"alice","installedVersion":"1.2.3"}}]}"""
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
      it.await { runtime.operatorAdminScopeAvailable.value && runtime.clawHubSkillMethods.value.isNotEmpty() }
    }
  }

  private companion object {
    const val REFERENCE = "@alice/registry-slug"
  }
}
