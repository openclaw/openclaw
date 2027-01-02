package ai.openclaw.app.ui

import ai.openclaw.app.GatewayTalkSetupState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.voice.VoiceWakeWordsSave
import android.content.Context
import android.speech.SpeechRecognizer
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSpeechRecognizer
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
class VoiceSettingsGatewayOwnerTest {
  @get:Rule val composeRule = createComposeRule()

  @Test
  fun equalGatewayWordsRetireOldDraftButSameGatewayReconnectPreservesIt() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs =
      SecurePrefs(
        app,
        app.getSharedPreferences("wake-owner-${UUID.randomUUID()}", Context.MODE_PRIVATE),
      )
    val wasAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(app)
    ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(true)
    val runtime =
      NodeRuntime(
        app,
        prefs,
        NodeRuntimeMode.Live,
        initialForeground = false,
        initialReconnectSuppressed = true,
      )
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val gatewayA = gateway.endpoint
    val gatewayB = gateway.addGateway()
    val methods = setOf("agents.list", "voicewake.get", "voicewake.set", "talk.catalog", "talk.config")
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    val writes = ConcurrentLinkedQueue<Pair<String, List<String>>>()
    gateway.respond = { request ->
      when (request.method) {
        "voicewake.set" -> {
          val triggers = request.params.getValue("triggers").jsonArray
          val words = triggers.map { it.jsonPrimitive.content }
          writes.add(request.gatewayId to words)
          if (words == listOf("Rejected")) "{}" else request.params.toString()
        }

        "talk.catalog", "talk.config" -> {
          "{}"
        }

        else -> {
          null
        }
      }
    }

    fun connect(endpoint: GatewayEndpoint) {
      runBlocking {
        gateway.connect(methods = methods, endpoint = endpoint)
        gateway.request("voicewake.get", endpoint)
        gateway.await { ReflectionHelpers.getField<String?>(runtime, "voiceWakeWordsGatewayStableId") == endpoint.stableId }
      }
    }

    fun editor(text: String) = composeRule.onNode(hasSetTextAction() and hasText(text))

    try {
      connect(gatewayA)
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("wake-owner", model)
      ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(model, "runtimeRef").value =
        runtime
      awaitRuntime {
        model.voiceWakeAvailable.first { it }
        model.isConnected.first { it }
      }
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme(dark = true) {
            SettingsDetailScreen(model, SettingsRoute.Voice, onBack = {})
          }
        }
      }
      composeRule.onNodeWithText("Voice Wake").performScrollTo().performClick()
      editor("openclaw").performScrollTo().performTextReplacement("Unsent gateway A phrase")
      composeRule.waitForIdle()
      prefs.setVoiceWakeWords(listOf("Words from another device"))
      composeRule.waitForIdle()
      editor("Unsent gateway A phrase").assertIsDisplayed()

      // Connectivity and equal authoritative refreshes must not discard this owner's edits.
      runtime.disconnect()
      composeRule.waitForIdle()
      awaitRuntime { model.isConnected.first { !it } }
      connect(gatewayA)
      composeRule.waitForIdle()
      awaitRuntime { model.isConnected.first { it } }
      composeRule.waitForIdle()
      editor("Unsent gateway A phrase").assertIsDisplayed()

      // Both Gateways use the defaults, including during the runtime's invalidation reset.
      runtime.disconnect()
      composeRule.waitForIdle()
      awaitRuntime { model.isConnected.first { !it } }
      connect(gatewayB)
      composeRule.waitForIdle()
      awaitRuntime { model.isConnected.first { it } }
      composeRule.waitForIdle()
      editor("Unsent gateway A phrase").assertDoesNotExist()
      editor("openclaw").performScrollTo().performTextReplacement("Gateway B phrase")
      prefs.setVoiceWakeWords(listOf("openclaw", "Changed elsewhere", "computer"))
      composeRule.waitForIdle()
      composeRule.onNodeWithText("Save wake words").performClick()
      composeRule.waitForIdle()
      awaitRuntime {
        while (runtime.voiceWakeWords.value.first() != "Gateway B phrase") delay(10)
      }
      assertEquals(
        listOf(gatewayB.stableId to listOf("Gateway B phrase", "Changed elsewhere", "computer")),
        writes.toList(),
      )
      composeRule.waitForIdle()
      editor("Gateway B phrase").assertIsDisplayed()
      prefs.setVoiceWakeWords(listOf("New phrase"))
      composeRule.waitForIdle()
      editor("New phrase").performTextReplacement("Rejected")
      composeRule.onNodeWithText("Save wake words").performClick()
      awaitRuntime { model.voiceWakeWordsSave.first { it == VoiceWakeWordsSave.Failed } }
      composeRule.onNodeWithText("Retry").assertExists()
      editor("Rejected").performTextReplacement(" ")
      composeRule.onNodeWithText("Save wake words").assertIsNotEnabled()
      composeRule.onNodeWithText("Retry").assertDoesNotExist()
      editor(" ").performTextReplacement("Recovered")
      composeRule.onNodeWithText("Retry").performScrollTo().performClick()
      awaitRuntime { model.voiceWakeWords.first { it == listOf("Recovered") } }
    } finally {
      composeRule.runOnIdle { mounted.value = false }
      try {
        models.clear()
      } finally {
        try {
          runBlocking { gateway.close() }
        } finally {
          ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(wasAvailable)
        }
      }
    }
  }

  @Test
  @Config(qualifiers = "en-rUS-w360dp-h1000dp-mdpi")
  fun dictationIsAvailableWhenGatewayTranscriptionNeedsSetup() {
    assertDictationReadiness(
      deviceAvailable = true,
      transcriptionReady = false,
      expectedDescription = "On-device recognition available",
    )
  }

  @Test
  @Config(qualifiers = "en-rUS-w360dp-h1000dp-mdpi")
  fun gatewayTranscriptionCannotMakeOnDeviceDictationAvailable() {
    assertDictationReadiness(
      deviceAvailable = false,
      transcriptionReady = true,
      expectedDescription = "On-device recognition unavailable",
    )
  }

  private fun assertDictationReadiness(
    deviceAvailable: Boolean,
    transcriptionReady: Boolean,
    expectedDescription: String,
  ) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs = SecurePrefs(app, app.getSharedPreferences("dictation-readiness-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val wasAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(app)
    ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(deviceAvailable)
    val runtime =
      NodeRuntime(
        app,
        prefs,
        NodeRuntimeMode.Live,
        initialForeground = false,
        initialReconnectSuppressed = true,
      )
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    gateway.respond = { request ->
      when (request.method) {
        "talk.catalog" -> {
          """
          {
            "realtime":{"ready":true,"activeProvider":"openai","providers":[{"id":"openai","label":"OpenAI Realtime","configured":true}]},
            "transcription":{"ready":$transcriptionReady,"activeProvider":"deepgram","providers":[{"id":"deepgram","label":"Deepgram","configured":$transcriptionReady}]}
          }
          """.trimIndent()
        }

        "talk.config" -> {
          "{}"
        }

        else -> {
          null
        }
      }
    }
    try {
      runBlocking { gateway.connect(methods = setOf("agents.list", "talk.catalog", "talk.config")) }
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("dictation-readiness", model)
      ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(model, "runtimeRef").value = runtime
      awaitRuntime { model.isConnected.first { it } }
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme(dark = true) {
            SettingsDetailScreen(model, SettingsRoute.Voice, onBack = {})
          }
        }
      }
      awaitRuntime {
        model.talkSetupReadiness.first {
          (it.realtimeTalk as? GatewayTalkSetupState.Ready)?.provider?.id == "openai"
        }
      }
      composeRule.onNodeWithText("Dictation").performScrollTo()
      composeRule
        .onNode(hasText("Dictation") and hasText(expectedDescription))
        .assertIsDisplayed()
      composeRule
        .onNode(hasText("Realtime Talk") and hasText("Ready") and hasText("OpenAI Realtime via Gateway relay"))
        .assertIsDisplayed()
    } finally {
      composeRule.runOnIdle { mounted.value = false }
      try {
        models.clear()
      } finally {
        try {
          runBlocking { gateway.close() }
        } finally {
          ShadowSpeechRecognizer.setIsOnDeviceRecognitionAvailable(wasAvailable)
        }
      }
    }
  }

  private fun awaitRuntime(block: suspend () -> Unit) {
    drainWithMainLooper { withTimeout(5_000) { block() } }
  }
}
