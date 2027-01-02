package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayPluginsState
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPluginInstallReceipt
import ai.openclaw.app.chat.ChatPluginResult
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
class ChatPluginResultTest {
  @get:Rule val composeRule = createComposeRule()

  @Test
  fun receiptsReportEachInstallAndOpenOnlyThatPlugin() {
    val opened = mutableListOf<ChatPluginTarget>()
    composeRule.setContent {
      ClawDesignTheme {
        val access = ChatPluginAccess(connected = true, adminAccess = true, gatewayName = "Studio", plugins = GatewayPluginsState(), open = { opened += it })
        CompositionLocalProvider(LocalChatPluginAccess provides access) {
          Column {
            ChatPluginParts(
              listOf(
                ChatPluginInstallReceipt("github", "GitHub", installed = false, error = "Timed out."),
                ChatPluginInstallReceipt("notes", "Notes", installed = false, error = "Package not found."),
                ChatPluginInstallReceipt("github", "GitHub", installed = true),
              ).map { ChatMessageContent(type = "template_plugin_install", pluginInstall = it) },
            )
          }
        }
      }
    }

    composeRule.onNodeWithText("Timed out.").assertDoesNotExist()
    composeRule.onNodeWithText("Package not found.").assertExists()
    composeRule.onNodeWithText("GitHub installed").performClick()
    assertEquals(listOf(ChatPluginTarget(catalogId = null, pluginId = "github", name = "GitHub")), opened)
  }

  @Test
  fun resultsFollowTheLastReplyOfTheirOwnTurn() {
    val first = message("assistant", text("Checking."), phase = "commentary")
    val tool = message("toolresult", ChatMessageContent(type = "toolResult", toolActivity = ChatToolActivity("call", "events", null, null, false, pluginResult = ChatPluginResult("calendar", "Two events on Friday"))))
    val answer = message("assistant", text("Two reviews are scheduled."))
    val nextAnswer = message("assistant", text("You're welcome."))
    val messages = listOf(message("user", text("What's scheduled?")), first, tool, answer, message("user", text("Thanks")), nextAnswer)
    val results = chatPluginResults(messages, answer)
    assertEquals(listOf(ChatPluginResult("calendar", "Two events on Friday")), results)
    assertEquals(emptyList<ChatPluginResult>(), chatPluginResults(messages, first))
    assertEquals(emptyList<ChatPluginResult>(), chatPluginResults(messages, nextAnswer))

    val hidden = mutableStateOf(emptySet<String>())
    var inventoryRequested = false
    composeRule.setContent {
      ClawDesignTheme {
        val access =
          ChatPluginAccess(
            connected = false,
            adminAccess = false,
            gatewayName = "Studio",
            plugins = GatewayPluginsState(),
            requestInventory = { inventoryRequested = true },
            resultsHidden = { it in hidden.value },
            setResultsHidden = { id, off -> hidden.value = if (off) hidden.value + id else hidden.value - id },
          )
        CompositionLocalProvider(LocalChatPluginAccess provides access) { Column { ChatPluginResults(results + ChatPluginResult("notes", "One note")) } }
      }
    }
    composeRule.onNodeWithText("Two events on Friday").assertExists()
    composeRule.runOnIdle { assertTrue(inventoryRequested) }
    composeRule.onNodeWithContentDescription("calendar plugin settings").performClick()
    composeRule.onNodeWithText("Show results in this chat").performClick()
    composeRule.onNodeWithText("Two events on Friday").assertDoesNotExist()
    composeRule.onNodeWithText("calendar is off in this chat").assertExists()
    composeRule.onNodeWithText("One note").assertExists()
  }

  private fun text(value: String) = ChatMessageContent(text = value)

  private fun message(
    role: String,
    content: ChatMessageContent,
    phase: String? = null,
  ) = ChatMessage(id = "$role-${content.text}", role = role, content = listOf(content), timestampMs = 1, phase = phase)
}
