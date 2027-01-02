package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.withKeyDown
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.config.ConfigurationRegistry

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "w360dp-h800dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatCodeBlockLayoutTest {
  @get:Rule
  val composeRule = createComposeRule()

  private lateinit var clipboard: ClipboardManager
  private var previousClip: ClipData? = null

  @Before
  fun setUp() {
    assertEquals(GraphicsMode.Mode.NATIVE, ConfigurationRegistry.get(GraphicsMode.Mode::class.java))
    clipboard = RuntimeEnvironment.getApplication().getSystemService(ClipboardManager::class.java)
    previousClip = clipboard.primaryClip
  }

  @After
  fun restoreClipboard() {
    previousClip?.let(clipboard::setPrimaryClip) ?: clipboard.clearPrimaryClip()
  }

  @Test
  fun longCodeOpensInFullAndQuotesLinesPickedInAnyOrder() {
    val code = "FIRST_LINE\r\n\n" + (3..699).joinToString("\n") { "line $it" } + "\nLAST_LINE\n"
    var quoted: String? = null
    val readers = ChatReaders(quote = { quoted = it })
    show {
      CompositionLocalProvider(LocalChatReaders provides readers) {
        readers.Sheet()
        ChatCodeBlock(code = code, language = "text")
      }
    }

    composeRule.onNodeWithText("LAST_LINE", substring = true).assertDoesNotExist()
    assertCopiedSource(code)
    click("Show all 700 lines")
    composeRule.onNode(hasScrollToIndexAction()).performScrollToIndex(699)
    visibleGlyph("LAST_LINE")
    click("Select lines")
    composeRule.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
    click("Select line 3")
    click("Select line 1")
    composeRule.onNodeWithText("Lines 1–3").assertIsDisplayed()
    composeRule.onNode(hasSetTextAction()).performTextInput("Why is this empty?")
    click("Add selection to chat")
    assertEquals("Text · Lines 1–3\n> FIRST_LINE\n> \n> line 3\nWhy is this empty?", quoted)
    composeRule.onNodeWithText("Lines 1–3").assertDoesNotExist()
  }

  @Test
  fun anOpenReaderSurvivesTheReplyBecomingHistory() {
    val steps = mutableStateOf(20)
    val live = mutableStateOf(true)
    val readers = ChatReaders()
    show {
      CompositionLocalProvider(LocalChatReaders provides readers) {
        readers.Sheet()
        val code = (1..steps.value).joinToString("\n") { "step $it" }
        key(live.value) { ChatMarkdown("```\n$code\n```", ClawTheme.colors.text, isStreaming = live.value) }
      }
    }
    click("Show all 20 lines")
    composeRule.runOnIdle { steps.value = 40 }
    composeRule.onNode(hasScrollToIndexAction()).performScrollToIndex(39)
    visibleGlyph("step 40")
    composeRule.runOnIdle { live.value = false }
    visibleGlyph("step 40")
  }

  @Test
  fun veryLongLinesKeepEveryCharacterWithoutSplittingGraphemes() {
    val tail = "👩\u200D💻Y"
    show { ChatCodeLines(code = "x".repeat(16_383) + tail + "\nlast", language = null, wrap = true, modifier = Modifier.fillMaxSize()) }
    composeRule.onNode(hasScrollToIndexAction()).performScrollToIndex(1)
    assertTrue(
      renderedText("Y")
        .second.layoutInput.text.text
        .endsWith(tail),
    )
    composeRule.onNodeWithText("2").assertExists()
  }

  @Test
  fun shortCodeKeepsItsCompleteHighlightedMonospaceLayoutWithCopy() {
    val code = "val answer = \"short\"\n  "
    show { ChatCodeBlock(code = code, language = "kotlin") }

    composeRule.onNodeWithText("Kotlin").assertIsDisplayed()
    visibleGlyph("short")
    val (_, layout) = renderedText("short")
    assertEquals(code.trimEnd(), layout.layoutInput.text.text)
    assertEquals(FontFamily.Monospace, layout.layoutInput.style.fontFamily)
    assertTrue(
      "Short completed code must retain syntax highlighting",
      layout.layoutInput.text.spanStyles
        .isNotEmpty(),
    )
    composeRule.onNodeWithText("Show all", substring = true).assertDoesNotExist()
    assertCopiedSource(code)
  }

  @OptIn(ExperimentalTestApi::class)
  @Test
  fun readableTextChunksPreserveSourceLinesAndSelectAllCopiesWholeDocument() {
    assertEquals(emptyList<String>(), chatReadableTextChunks(""))
    val longLine = "a".repeat(4_096) + "b"
    assertEquals(listOf(longLine), chatReadableTextChunks(longLine))
    val doc = "\n" + (1..150).joinToString("\n") { if (it == 41) "" else "line-$it" }
    val chunks = chatReadableTextChunks(doc)
    assertTrue(chunks.size >= 4)
    assertTrue(chunks.all { it.isNotEmpty() })
    assertEquals(doc, chunks.joinToString("\n"))

    val selectionState = SelectionState()
    show {
      ChatReadableTextBody(doc, ClawTheme.type.mono, ClawTheme.colors.text, Modifier.fillMaxSize(), selectionState = selectionState)
    }
    composeRule.onNodeWithText("line-150", substring = true).assertDoesNotExist()
    val firstChunk = composeRule.onNodeWithText("line-1", substring = true)
    val (_, layout) = renderedText("line-1")
    val chunkText = layout.layoutInput.text.text
    val hit = layout.getBoundingBox(chunkText.indexOf("line-1") + 2).center

    composeRule.runOnIdle { selectionState.selectAll() }
    composeRule.waitForIdle()
    firstChunk.performKeyInput { withKeyDown(Key.CtrlLeft) { pressKey(Key.C) } }
    composeRule.waitForIdle()
    val copied =
      clipboard.primaryClip
        ?.getItemAt(0)
        ?.text
        ?.toString()
    assertEquals(doc, copied)

    firstChunk.performMouseInput {
      moveTo(hit)
      doubleClick(hit)
    }
    composeRule.waitForIdle()
    firstChunk.performKeyInput { withKeyDown(Key.CtrlLeft) { pressKey(Key.C) } }
    composeRule.waitForIdle()
    val partial =
      clipboard.primaryClip
        ?.getItemAt(0)
        ?.text
        ?.toString()
    assertEquals("line", partial)
  }

  private fun show(
    height: Dp = 800.dp,
    content: @Composable () -> Unit,
  ) {
    composeRule.setContent {
      ClawDesignTheme {
        Box(Modifier.size(360.dp, height).clipToBounds()) { content() }
      }
    }
  }

  private fun click(label: String) {
    composeRule
      .onNode((hasText(label) or hasContentDescription(label)) and hasClickAction())
      .assertIsDisplayed()
      .assertIsEnabled()
      .performClick()
  }

  private fun assertCopiedSource(expected: String) {
    clipboard.setPrimaryClip(ClipData.newPlainText("before copy", "not the code"))
    click("Copy code")
    composeRule.runOnIdle {
      assertEquals(
        "Copy code must retain the full source, not just the visible layout or trimmed display",
        expected,
        clipboard.primaryClip
          ?.getItemAt(0)
          ?.text
          ?.toString(),
      )
    }
  }

  private fun renderedText(marker: String): Pair<SemanticsNode, TextLayoutResult> {
    val target = composeRule.onNode(hasText(marker, substring = true), useUnmergedTree = true).assertIsDisplayed()
    val layouts = mutableListOf<TextLayoutResult>()
    target.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action -> assertTrue(action(layouts)) }
    return target.fetchSemanticsNode() to layouts.single()
  }

  private fun visibleGlyph(marker: String): Rect {
    val (node, layout) = renderedText(marker)
    val start =
      layout.layoutInput.text.text
        .lastIndexOf(marker)
    assertTrue("The rendered layout must contain $marker", start >= 0)
    var lastGlyph = Rect.Zero
    marker.indices.forEach { index ->
      val glyph = layout.getBoundingBox(start + index).translate(node.positionInRoot)
      assertTrue("$marker glyph $index needs finite positive geometry", glyph.left.isFinite() && glyph.top.isFinite() && glyph.width > 0 && glyph.height > 0)
      assertTrue(
        "$marker glyph $index must be inside the clipped code viewport: $glyph vs ${node.boundsInRoot}",
        node.boundsInRoot.contains(glyph.topLeft) && node.boundsInRoot.contains(glyph.bottomRight - Offset(0.01f, 0.01f)),
      )
      lastGlyph = glyph
    }
    return lastGlyph
  }
}
