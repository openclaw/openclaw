package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayControlPage
import ai.openclaw.app.chat.ChatBrowserTab
import ai.openclaw.app.ui.OpenClawTheme
import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [31], qualifiers = "w400dp-h900dp-mdpi", application = Application::class)
class ChatBrowserPreviewAccessibilityTest {
  @get:Rule
  val composeRule = createComposeRule()

  private val tabs =
    listOf(
      ChatBrowserTab("host", null, "openclaw", "travel", "https://example.test/travel", "Travel checklist"),
      ChatBrowserTab("host", null, "openclaw", "hotel", "https://example.test/hotel", "Hotel"),
    )

  private val page = GatewayControlPage(baseUrl = "https://gateway.example.test", tlsFingerprintSha256 = null, browserFocusAvailable = true)

  @Test
  fun previewTakesInputOnlyWhileYouControlTheCurrentTab() {
    val connected = mutableStateOf(true)
    composeRule.setContent {
      OpenClawTheme {
        ChatBrowserSheet(tabs, tabs.first(), "agent:main:travel", page, connected.value, canControl = true, onReconnect = {}, onDismiss = {})
      }
    }
    composeRule.onNodeWithContentDescription("Travel checklist").performClick()
    composeRule.onNodeWithText("Control browser").performClick()
    composeRule.onNodeWithContentDescription("Travel checklist").assertDoesNotExist()
    composeRule.onNodeWithText("Done").performClick()
    composeRule.onNodeWithContentDescription("Travel checklist").assertIsDisplayed()

    // Another tab starts as a preview, and so does the same tab after a reconnect.
    composeRule.onNodeWithText("Control browser").performClick()
    composeRule.onNodeWithText("Hotel").performClick()
    composeRule.onNodeWithContentDescription("Hotel").assertIsDisplayed()
    composeRule.onNodeWithText("Control browser").performClick()
    composeRule.runOnIdle { connected.value = false }
    composeRule.onNodeWithText("Browser disconnected").assertIsDisplayed()
    composeRule.runOnIdle { connected.value = true }
    composeRule.onNodeWithContentDescription("Hotel").assertIsDisplayed()
  }
}
