package ai.openclaw.app.ui

import ai.openclaw.app.AndroidScreenshotFixture
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.NodeRuntime
import ai.openclaw.app.NodeRuntimeMode
import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.closeNodeRuntimeTestFixture
import ai.openclaw.app.drainWithMainLooper
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.Context
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w412dp-h892dp-mdpi")
class SessionNameFieldTest {
  @get:Rule val composeRule = createComposeRule()

  @Test
  fun chatAndFolderNamesAcceptTheGatewayLimitAndExplainLongerOnes() {
    val app = RuntimeEnvironment.getApplication() as NodeApp
    val prefs = SecurePrefs(app, app.getSharedPreferences("name-field-${UUID.randomUUID()}", Context.MODE_PRIVATE))
    val gateway = AndroidScreenshotFixture.gatewayId
    prefs.gatewayRegistry.upsert(GatewayRegistryEntry(gateway, GatewayRegistryEntryKind.MANUAL, "Synthetic Gateway"))
    prefs.gatewayRegistry.setActive(gateway)
    val runtime = NodeRuntime(app, prefs, NodeRuntimeMode.ScreenshotFixture)
    val models = ViewModelStore()
    val mounted = mutableStateOf(true)
    val sent = mutableListOf<ChatSessionPatch>()
    val actions =
      SessionActions(CoroutineScope(Dispatchers.Unconfined), { gateway }, {
        sent += it
        true
      })
    try {
      drainWithMainLooper { runtime.chat.sessions.first { it.isNotEmpty() } }
      val model = MainViewModel(app, prefs, SavedStateHandle())
      models.put("name-field", model)
      ReflectionHelpers.getField<MutableStateFlow<NodeRuntime?>>(model, "runtimeRef").value = runtime
      composeRule.setContent {
        if (mounted.value) ClawDesignTheme(dark = false) { SessionActionsHost(actions, model, onOpenChat = {}) }
      }
      val chat =
        runtime.chat.sessions.value
          .first()
      for (rename in listOf(true, false)) {
        sent.clear()
        composeRule.runOnIdle {
          actions.rename(chat)
          if (!rename) actions.showNewFolder(chat)
        }
        val field = composeRule.onNode(hasSetTextAction())
        field.performTextReplacement("x".repeat(513))
        composeRule.onNodeWithText("Use 512 characters or fewer.").assertIsDisplayed()
        composeRule.onNodeWithText("Save").assertIsNotEnabled()
        field.performImeAction()
        composeRule.runOnIdle { assertEquals(emptyList<ChatSessionPatch>(), sent) }

        val longest = "x".repeat(512)
        field.performTextReplacement(longest)
        composeRule.onNodeWithText("Use 512 characters or fewer.").assertDoesNotExist()
        composeRule.onNodeWithText("Save").assertIsEnabled().performClick()
        composeRule.runOnIdle { assertEquals(longest, sent.single().let { if (rename) it.label else it.category }) }
      }
    } finally {
      composeRule.runOnIdle { mounted.value = false }
      try {
        models.clear()
      } finally {
        closeNodeRuntimeTestFixture(runtime)
      }
    }
  }
}
