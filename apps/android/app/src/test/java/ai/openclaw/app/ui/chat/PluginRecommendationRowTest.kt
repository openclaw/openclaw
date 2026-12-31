package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayPluginInstallSource
import ai.openclaw.app.GatewayPluginInventory
import ai.openclaw.app.GatewayPluginListing
import ai.openclaw.app.GatewayPluginListingState
import ai.openclaw.app.GatewayPluginsState
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPluginRecommendation
import ai.openclaw.app.parsePluginInventory
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
class PluginRecommendationRowTest {
  @get:Rule val composeRule = createComposeRule()

  private val github = ChatPluginRecommendation("ch_github", "GitHub", official = true)
  private val diffs = ChatPluginRecommendation("ch_diffs", "Diffs", official = true, pluginId = "diffs")

  @Test
  fun assistantRowsShowTheGatewayStateAndOpenTheExactListing() {
    val inventory: GatewayPluginInventory? =
      parsePluginInventory("""{"plugins":[{"id":"diffs","name":"Diffs","origin":"bundled","installed":true,"enabled":true,"state":"enabled"}]}""", Json)
    val listing =
      GatewayPluginListing(
        id = "ch_github",
        name = "GitHub",
        publisher = "OpenClaw",
        publisherHandle = "@openclaw",
        official = true,
        installed = false,
        pluginId = null,
        version = "1.0.0",
        install = GatewayPluginInstallSource.ClawHub("@openclaw/github"),
        summary = null,
        websiteUrl = null,
        features = emptyList(),
        category = null,
      )
    val opened = mutableListOf<ChatPluginTarget>()
    val requested = mutableListOf<String>()
    var inventoryRequests = 0
    val state = mutableStateOf(GatewayPluginsState(inventory = inventory))
    val adminAccess = mutableStateOf(true)
    composeRule.setContent {
      ClawDesignTheme {
        val access =
          ChatPluginAccess(connected = true, adminAccess = adminAccess.value, gatewayName = "Studio", plugins = state.value, loadListing = { requested += it }, requestInventory = { inventoryRequests++ }, open = { opened += it })
        CompositionLocalProvider(LocalChatPluginAccess provides access) { Message("assistant") }
      }
    }

    composeRule.onNodeWithText("Official").assertExists()
    composeRule.onNodeWithText("Built-in · Enabled").assertExists()
    composeRule.runOnIdle {
      assertEquals(setOf("ch_github", "ch_diffs"), requested.toSet())
      assertEquals(1, inventoryRequests)
      state.value = state.value.copy(listings = mapOf("ch_github" to GatewayPluginListingState.Loaded(listing)))
    }
    composeRule.onNodeWithText("@openclaw · Official").assertExists()
    composeRule.onNodeWithText("Review").performClick()
    composeRule.runOnIdle { adminAccess.value = false }
    composeRule.onNodeWithText("@openclaw · Admin required").assertExists()
    composeRule.onNodeWithText("Review").assertDoesNotExist()
    composeRule.onNodeWithText("GitHub").performClick()
    val target = ChatPluginTarget("ch_github", null, "GitHub", official = true)
    assertEquals(listOf(target.copy(confirmingInstall = true), target), opened)
  }

  @Test
  fun rowsStayReadableOfflineAndNeverComeFromAPersonsMessage() {
    val requested = mutableListOf<String>()
    composeRule.setContent {
      ClawDesignTheme {
        val access = ChatPluginAccess(connected = false, adminAccess = false, gatewayName = "Studio", plugins = GatewayPluginsState(), loadListing = { requested += it })
        CompositionLocalProvider(LocalChatPluginAccess provides access) {
          Column {
            Message("assistant", listOf(github))
            Message("user", listOf(diffs))
          }
        }
      }
    }

    composeRule.onNodeWithText("GitHub").assertExists()
    composeRule.onNodeWithText("Diffs").assertDoesNotExist()
    composeRule.runOnIdle { assertTrue(requested.isEmpty()) }
  }

  @Composable
  private fun Message(
    role: String,
    recommendations: List<ChatPluginRecommendation> = listOf(github, diffs),
  ) {
    ChatBubble(
      messageId = "reply-$role",
      entryId = "reply-$role",
      role = role,
      live = false,
      content = recommendations.map { ChatMessageContent(type = "clawhub", pluginRecommendation = it) },
      timestampMs = 1L,
      onReplyMessage = {},
      sessionActionsEnabled = false,
      onRewindMessage = {},
      onForkMessage = {},
      speechState = null,
      onToggleListen = { _, _ -> },
      inlineMediaPlaybackBlocked = false,
      inlineWidgetResolverReady = false,
      resolveInlineWidgetResource = { _, _ -> null },
      loadImageArtifact = { null },
      loadMediaArtifact = { _, _, _ -> null },
    )
  }
}
