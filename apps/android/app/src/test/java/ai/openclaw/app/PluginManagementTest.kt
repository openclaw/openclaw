package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import android.content.Context
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PluginManagementTest {
  private val json = Json { ignoreUnknownKeys = true }
  private val gateways = mutableListOf<NodeRuntimeGatewayTestFixture>()

  @After
  fun closeRuntimes() = runBlocking { gateways.forEach { it.close() } }

  @Test
  fun inventoryKeepsOnlyInstalledPluginsAndExplainsTheirState() {
    val inventory =
      parsePluginInventory(
        """
        {"mutationAllowed":true,"diagnostics":[],"plugins":[
          {"id":"diffs","name":"Diffs","origin":"bundled","installed":true,"enabled":true,"state":"enabled","runtime":{"state":"unloaded"}},
          {"id":"slack","name":"Slack","origin":"bundled","installed":true,"enabled":true,"state":"needs-setup","channelIds":["slack"]},
          {"id":"call","name":"Voice Call","origin":"global","clawhubPackage":"@openclaw/voice-call","installed":true,"enabled":false,"state":"disabled"},
          {"id":"notes","name":"Release Notes","origin":"global","installed":true,"enabled":true,"state":"enabled","runtime":{"state":"service-failed","error":"Package not found."}},
          {"id":"github","name":"GitHub","installed":false,"enabled":false,"state":"not-installed"}
        ]}
        """.trimIndent(),
        json,
      )

    assertEquals(
      listOf(
        Triple("diffs", GatewayPluginStatus.Enabled, GatewayPluginSource.BuiltIn),
        Triple("slack", GatewayPluginStatus.NeedsSetup, GatewayPluginSource.BuiltIn),
        Triple("call", GatewayPluginStatus.Disabled, GatewayPluginSource.ClawHub),
        Triple("notes", GatewayPluginStatus.Failed, GatewayPluginSource.Installed),
      ),
      inventory?.plugins?.map { Triple(it.id, it.status, it.source) },
    )
    assertEquals("Package not found.", inventory?.plugins?.last()?.problem)
  }

  @Test
  fun listingDescribesOnlyTheRequestedPlugin() {
    val raw =
      """{"plugin":{"id":"local_diffs","catalog":{"name":"Diffs"},"local":{"pluginId":"diffs"}},"detail":{"documentationUrl":"javascript:alert(1)","repositoryUrl":"https://example.com/diffs","author":{"displayName":"OpenClaw"},"channels":["diffs"],"contracts":{"tools":["compare"],"webSearchProviders":["x"],"gatewayMethodDispatch":["y"]}}}"""

    val listing = parsePluginListing(raw, "local_diffs", json)
    assertEquals("https://example.com/diffs", listing?.websiteUrl)
    assertEquals(listOf(listOf("compare"), emptyList(), emptyList<String>()), listing?.features?.map { it.names })
    assertNull(parsePluginListing(raw, "local_other", json))
  }

  @Test
  fun savedChangeStaysPendingUntilTheInventoryShowsIt() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      var enabled = true
      var savedReply = { """{"ok":true,"restartRequired":true}""" }
      gateway.respond = { request ->
        when (request.method) {
          "plugins.list" -> """{"mutationAllowed":true,"plugins":[{"id":"diffs","name":"Diffs","installed":true,"enabled":$enabled,"state":"${if (enabled) "enabled" else "disabled"}"}]}"""
          "plugins.setEnabled" -> savedReply()
          else -> null
        }
      }
      val change = { runtime.pluginsState.value.changes["diffs"] }

      runtime.setPluginEnabled("diffs", false)
      runtime.setPluginEnabled("diffs", false)
      gateway.await { change()?.stage == GatewayPluginChange.Stage.Pending(restartRequired = true) }
      assertEquals(1, gateway.requests.count { it.method == "plugins.setEnabled" })

      enabled = false
      runtime.refreshPlugins()
      gateway.await { change()?.stage == GatewayPluginChange.Stage.RestartRequired }
      assertEquals("reading the state again must not repeat the write", 1, gateway.requests.count { it.method == "plugins.setEnabled" })

      savedReply = { throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "Review this plugin first.")) }
      runtime.setPluginEnabled("diffs", true)
      gateway.await { change()?.stage == GatewayPluginChange.Stage.Failed("Review this plugin first.") }
      assertFalse(
        runtime.pluginsState.value.inventory!!
          .plugins
          .single()
          .enabled,
      )
    }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val prefs = app.getSharedPreferences("plugins.${UUID.randomUUID()}", Context.MODE_PRIVATE)
    return NodeRuntimeGatewayTestFixture(NodeRuntime(app, SecurePrefs(app, securePrefsOverride = prefs))).also {
      gateways += it
      it.connect()
    }
  }
}
