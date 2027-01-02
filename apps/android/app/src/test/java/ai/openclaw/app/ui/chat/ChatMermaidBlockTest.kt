package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "w360dp-h800dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatMermaidBlockTest {
  @get:Rule
  val composeRule = createComposeRule()

  private lateinit var clipboard: ClipboardManager
  private var previousClip: ClipData? = null

  @Before
  fun saveClipboard() {
    clipboard = RuntimeEnvironment.getApplication().getSystemService(ClipboardManager::class.java)
    previousClip = clipboard.primaryClip
  }

  @After
  fun restoreClipboard() {
    previousClip?.let(clipboard::setPrimaryClip) ?: clipboard.clearPrimaryClip()
  }

  @Test
  fun closedStreamingFenceExposesTouchControlsAndCopiesTheWholeSource() {
    val source = "flowchart LR\n    A[Gateway] --> B[Worker]\n"
    val markdown = mutableStateOf("```mermaid\n$source")
    composeRule.setContent {
      ClawDesignTheme {
        Box(Modifier.width(320.dp)) {
          ChatMarkdown(markdown.value, textColor = ClawTheme.colors.text, isStreaming = true)
        }
      }
    }
    composeRule.onNodeWithContentDescription("Rendering diagram…").assertDoesNotExist()
    composeRule.runOnIdle { markdown.value += "```\n" }
    composeRule.waitUntil(5_000) { composeRule.onAllNodesWithText("Couldn’t draw this diagram").fetchSemanticsNodes().isNotEmpty() }
    composeRule.onNodeWithText(source.trimEnd()).assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Copy code").performClick()
    composeRule.runOnIdle {
      assertEquals(
        source,
        clipboard.primaryClip
          ?.getItemAt(0)
          ?.text
          ?.toString(),
      )
    }
  }

  @Test
  fun jsonOpensAsATreeAndKeepsItsOriginalSource() {
    val source = """{"title": "Open \u0022studio\"", "note": null, "cover": {"image": "Sunset.jpg"}, "steps": ["Draft", "Ship"]}"""
    val broken = listOf("""{"title": """, """{"token": YOUR_TOKEN}""")
    val code = mutableStateOf(source)
    composeRule.setContent {
      ClawDesignTheme { key(code.value) { ChatCodeReader(code.value, "json", onQuote = null, onDismiss = {}) } }
    }
    composeRule.waitUntil(5_000) { composeRule.onAllNodesWithText("Tree").fetchSemanticsNodes().isNotEmpty() }
    listOf("title: Open \"studio\"", "note: null", "image: Sunset.jpg").forEach { composeRule.onNodeWithText(it).assertIsDisplayed() }
    composeRule.onNodeWithText("0: Draft").assertDoesNotExist()
    composeRule.onNodeWithText("steps").performClick()
    composeRule.onNodeWithText("0: Draft").assertExists()
    composeRule.onNodeWithContentDescription("Copy code").performClick()
    composeRule.runOnIdle {
      assertEquals(
        source,
        clipboard.primaryClip
          ?.getItemAt(0)
          ?.text
          ?.toString(),
      )
    }
    composeRule.onNodeWithText("Raw").performClick()
    composeRule.onNodeWithText(source).assertIsDisplayed()
    composeRule.onNodeWithText("Tree").performClick()
    composeRule.onNodeWithText("0: Draft").assertExists()
    broken.forEach { text ->
      composeRule.runOnIdle { code.value = text }
      composeRule.onNodeWithText("Tree").assertDoesNotExist()
      composeRule.onNodeWithText(text.trimEnd()).assertIsDisplayed()
    }
  }
}
