package ai.openclaw.app.ui

import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeGatewayTestFixture
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.bindNodeRuntimeTestFixture
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import android.os.Looper
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SkillsSettingsScreenTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun browseInstallsTheReviewedReleaseOnceAndOpensThatSkill() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val originalRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("skills-browse-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val viewModels = ViewModelStore()
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.Live)
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val mounted = mutableStateOf(true)
    val installed = AtomicBoolean(false)
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      gateway.respond = { wire ->
        when (wire.method) {
          "skills.status" -> {
            val linkCheck =
              """,{"skillKey":"link-check","name":"Link check","source":"openclaw-workspace","eligible":true,"clawhub":{"valid":true,"slug":"link-check","ownerHandle":"studio","installedVersion":"1.2.0"}}"""
            """{"skills":[{"skillKey":"review","name":"Review","source":"openclaw-workspace","eligible":true}${if (installed.get()) linkCheck else ""}]}"""
          }

          "skills.search" -> {
            """{"results":[{"slug":"link-check","installRef":"@studio/link-check","ownerHandle":"studio","displayName":"Link check","version":"1.2.0"},{"slug":"link-check","installRef":"@library/link-check","ownerHandle":"library","displayName":"Link check","version":"2.0.0"}]}"""
          }

          "skills.detail" -> {
            val library = "library" in wire.params.toString()
            """{"selectedRelease":{"version":"${if (library) "2.0.0" else "1.2.0"}"},"moderation":{"isMalwareBlocked":$library}}"""
          }

          "skills.install" -> {
            installed.set(true)
            """{"version":"1.2.0"}"""
          }

          else -> {
            null
          }
        }
      }
      runBlocking { gateway.connect(methods = setOf("agents.list", "skills.status", "skills.search", "skills.detail", "skills.install")) }
      val viewModel = MainViewModel(app, prefs, SavedStateHandle()).also { viewModels.put("skills", it) }
      viewModel.refreshSkills()
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { SkillsSettingsScreen(viewModel = viewModel, onBack = {}) }
        }
      }

      fun await(text: String) {
        composeRule.waitUntil(5_000) {
          shadowOf(Looper.getMainLooper()).idle()
          composeRule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
        }
      }
      await("Browse")
      composeRule.onNodeWithText("Browse").performClick()

      await("@library · 2.0.0")
      composeRule.onNodeWithText("@library · 2.0.0").performClick()
      await("ClawHub blocked this release.")
      composeRule.onNodeWithText("Verify and install").assertDoesNotExist()
      composeRule.onNodeWithText("Dismiss").performClick()
      composeRule.onNodeWithText("Blocked").assertExists()

      composeRule.onNodeWithText("@studio · 1.2.0").performClick()
      await("Verify and install")
      composeRule.onNodeWithText("Verify and install").performClick()
      await("Installed on ")
      composeRule.onNodeWithText("View skill").performClick()
      composeRule.onNodeWithText("ClawHub · @studio · 1.2.0").assertExists()

      composeRule.onNodeWithContentDescription("Back").performClick()
      composeRule.onNodeWithText("@studio · 1.2.0").performClick()
      composeRule.onNodeWithText("Verify and install").assertDoesNotExist()
      composeRule.onNodeWithText("View skill").assertExists()
      assertEquals(1, gateway.requests.count { it.method == "skills.install" })
    } finally {
      try {
        composeRule.runOnIdle { mounted.value = false }
        viewModels.clear()
      } finally {
        try {
          runBlocking { gateway.close() }
        } finally {
          bindNodeRuntimeTestFixture(app, originalRuntime)
        }
      }
    }
  }

  @Test
  fun tryInChatPutsTheSuggestionInANewChatWithoutSendingIt() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val originalRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("skill-try-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val viewModels = ViewModelStore()
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.Live)
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val mounted = mutableStateOf(true)
    val rejectCreate = AtomicBoolean(true)
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      gateway.respond = { wire ->
        when (wire.method) {
          "skills.status" -> {
            """{"skills":[{"skillKey":"review","name":"Review","source":"openclaw-workspace","eligible":true}]}"""
          }

          "sessions.create" -> {
            if (rejectCreate.getAndSet(false)) throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "busy"))
            """{"ok":true,"key":"agent:main:dashboard:fresh"}"""
          }

          else -> {
            null
          }
        }
      }
      runBlocking { gateway.connect() }
      val viewModel = MainViewModel(app, prefs, SavedStateHandle()).also { viewModels.put("skills", it) }
      viewModel.refreshSkills()
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { SkillsSettingsScreen(viewModel = viewModel, onBack = {}) }
        }
      }

      fun await(done: () -> Boolean) =
        composeRule.waitUntil(5_000) {
          shadowOf(Looper.getMainLooper()).idle()
          done()
        }

      fun shows(text: String) = composeRule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
      await { shows("Review") }
      composeRule.onNodeWithText("Review").performClick()
      composeRule.onNodeWithText("Try in chat").performClick()
      composeRule.onNodeWithText("Use the Review skill.").assertIsDisplayed()

      composeRule.onNodeWithText("Open chat").performClick()
      await { shows("Couldn’t open a new chat. Try again.") }
      assertEquals(null, viewModel.chatDraft.value)

      composeRule.onNodeWithText("Open chat").performClick()
      await { viewModel.chatDraft.value != null }
      val draft = viewModel.chatDraft.value!!
      assertEquals("Use the Review skill.", draft.text)
      assertEquals("agent:main:dashboard:fresh", draft.owner?.sessionKey)
      assertEquals(HomeDestination.Chat, viewModel.requestedHomeDestination.value)
      assertEquals(0, gateway.requests.count { it.method == "chat.send" })
    } finally {
      try {
        composeRule.runOnIdle { mounted.value = false }
        viewModels.clear()
      } finally {
        try {
          runBlocking { gateway.close() }
        } finally {
          bindNodeRuntimeTestFixture(app, originalRuntime)
        }
      }
    }
  }

  @Test
  fun enableFailureIsVisibleInDetailAndSuccessfulRetryClearsIt() {
    assertDetailMutationFailure(initiallyEnabled = false)
  }

  @Test
  fun disableFailureIsVisibleInDetailAndSuccessfulRetryClearsIt() {
    assertDetailMutationFailure(initiallyEnabled = true)
  }

  private fun assertDetailMutationFailure(initiallyEnabled: Boolean) {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val originalRuntime = app.peekRuntime()
    val prefs = SecurePrefs(app, app.getSharedPreferences("skill-detail-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val viewModels = ViewModelStore()
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.Live)
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    val mounted = mutableStateOf(true)
    val enabled = AtomicBoolean(initiallyEnabled)
    val updates = ConcurrentLinkedQueue<JsonObject>()
    val rejectFirstUpdate = CompletableDeferred<Unit>()
    val errorText = if (initiallyEnabled) "Could not disable skill." else "Could not enable skill."
    try {
      bindNodeRuntimeTestFixture(app, runtime)
      gateway.respond = { wire ->
        when (wire.method) {
          "skills.status" -> {
            """{"skills":[{"skillKey":"fixture-skill","name":"Fixture skill","source":"openclaw-managed","disabled":${!enabled.get()},"eligible":true}]}"""
          }

          "skills.update" -> {
            val request = wire.params
            updates.add(request)
            if (updates.size == 1) {
              rejectFirstUpdate.await()
              throw GatewayRequestRejected(ErrorShape("INVALID_REQUEST", "Synthetic rejected skill update"))
            }
            enabled.set(
              request
                .getValue("enabled")
                .jsonPrimitive.boolean,
            )
            "{}"
          }

          else -> {
            null
          }
        }
      }
      runBlocking { gateway.connect(methods = setOf("agents.list", "skills.status", "skills.update")) }
      val viewModel = MainViewModel(app, prefs, SavedStateHandle()).also { viewModels.put("skills", it) }
      viewModel.refreshSkills()
      composeRule.setContent {
        if (mounted.value) {
          ClawDesignTheme { SkillsSettingsScreen(viewModel = viewModel, onBack = {}) }
        }
      }
      composeRule.waitUntil {
        runtime.skillsState.value.summary
          ?.size == 1 && runtime.operatorAdminScopeAvailable.value
      }
      composeRule.onNodeWithText("Fixture skill").performScrollTo().performClick()
      val toggle = composeRule.onNode(isToggleable())
      toggle.performScrollTo().assertIsEnabled()
      if (initiallyEnabled) toggle.assertIsOn() else toggle.assertIsOff()
      composeRule.onNodeWithText(errorText).assertDoesNotExist()
      toggle.performClick()
      composeRule.waitUntil { updates.size == 1 && "fixture-skill" in runtime.skillMutationKeys.value }
      toggle.assertIsNotEnabled()
      composeRule.onNodeWithText(errorText).assertDoesNotExist()
      rejectFirstUpdate.complete(Unit)
      composeRule.waitUntil { runtime.skillsState.value.errorText != null && runtime.skillMutationKeys.value.isEmpty() }

      // Stay on the real detail screen: the list already renders this runtime-owned error.
      composeRule.onNodeWithText(errorText).performScrollTo().assertIsDisplayed()
      toggle.performScrollTo().assertIsEnabled()
      if (initiallyEnabled) toggle.assertIsOn() else toggle.assertIsOff()
      toggle.performClick()
      composeRule.waitUntil {
        updates.size == 2 &&
          runtime.skillMutationKeys.value.isEmpty() &&
          runtime.skillsState.value.summary
            ?.singleOrNull()
            ?.disabled == initiallyEnabled
      }
      composeRule.onNodeWithText(errorText).assertDoesNotExist()
      if (initiallyEnabled) toggle.assertIsOff() else toggle.assertIsOn()
      val expected = Json.parseToJsonElement("""{"skillKey":"fixture-skill","enabled":${!initiallyEnabled}}""")
      assertEquals(listOf(expected, expected), updates.toList())
    } finally {
      rejectFirstUpdate.cancel()
      try {
        composeRule.runOnIdle { mounted.value = false }
        viewModels.clear()
      } finally {
        try {
          runBlocking { gateway.close() }
        } finally {
          bindNodeRuntimeTestFixture(app, originalRuntime)
        }
      }
    }
  }
}
