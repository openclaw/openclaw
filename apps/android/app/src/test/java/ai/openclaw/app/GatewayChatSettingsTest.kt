package ai.openclaw.app

import android.content.Context
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
class GatewayChatSettingsTest {
  private val app = RuntimeEnvironment.getApplication()
  private val prefs = SecurePrefs(app, app.getSharedPreferences("chat-settings-${UUID.randomUUID()}", Context.MODE_PRIVATE))
  private val patches = mutableListOf<String>()
  private var verbose = "off"
  private var toolCalls = true
  private var canEdit = true
  private var gateway = ""
  private val settings =
    GatewayChatSettings(Json, prefs) {
      GatewayChatSettings.Connection(gateway, canEdit) { method, params ->
        if (method == "config.patch") {
          val patch = Json.parseToJsonElement(params).jsonObject
          assertEquals("hash-$verbose-$toolCalls", patch.getValue("baseHash").jsonPrimitive.content)
          val raw = patch.getValue("raw").jsonPrimitive.content
          patches += raw
          if ("verboseDefault" in raw) verbose = raw.substringAfter("verboseDefault\":\"").substringBefore('"') else toolCalls = "true" in raw
          "{}"
        } else {
          """{"hash":"hash-$verbose-$toolCalls","config":{"agents":{"defaults":{"verboseDefault":"$verbose"}},"ui":{"prefs":{"chatShowToolCalls":$toolCalls}}}}"""
        }
      }
    }

  @Test
  fun verbosityNeverOverwritesAChangeMadeElsewhere() =
    runTest {
      settings.refresh()
      assertTrue(settings.saveVerbosity(ChatVerbosity.Full))
      assertEquals(ChatVerbosity.Full, settings.verbosity.value.value)

      verbose = "on"
      assertFalse(settings.saveVerbosity(ChatVerbosity.Off))
      assertEquals("The newer choice must stay and be shown", ChatVerbosity.On, settings.verbosity.value.value)
      assertEquals(listOf("""{"agents":{"defaults":{"verboseDefault":"full"}}}"""), patches)
    }

  @Test
  fun displayChoicesStayOnThisPhoneUntilTheGatewayAcceptsThem() =
    runTest {
      canEdit = false
      prefs.setChatDisplayPreference(ChatDisplayPreference.ToolCalls, false)
      settings.share(ChatDisplayPreference.ToolCalls)
      settings.refresh()
      assertFalse(prefs.chatDisplayOptions.value.showToolCalls)

      canEdit = true
      gateway = "another-gateway"
      settings.shareOwed()
      assertTrue("Another Gateway must not receive the choice", toolCalls)
      gateway = ""
      settings.shareOwed()
      assertFalse(toolCalls)
      toolCalls = true
      settings.refresh()
      assertTrue("A shared choice follows other devices", prefs.chatDisplayOptions.value.showToolCalls)
    }
}
