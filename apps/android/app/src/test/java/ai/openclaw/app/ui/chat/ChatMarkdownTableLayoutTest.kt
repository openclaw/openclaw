package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawDesignTheme
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.State
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

private const val LONG_TEXT = "Copies the photo library to the second disk every night and checks each file."
private val TABLE_BACKGROUND = Color(0xFF102030)

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "en-rUS-w800dp-h600dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChatMarkdownTableLayoutTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun headerAndBodyTextFollowColumnAlignment() {
    composeRule.setContent {
      ClawDesignTheme(dark = true) {
        ChatMarkdown(
          text =
            """
            | Fruit | Color | Count | Price |
            | ----- | :---- | :---: | ----: |
            | Pear  | Green | 7     | 15    |
            | Strawberry jam | Dark red | 1,000,000 | 1,234.56 |
            """.trimIndent(),
          textColor = ClawTheme.colors.text,
        )
      }
    }

    assertLeadingSpace(0f, "Fruit", "Pear")
    assertLeadingSpace(0f, "Color", "Green")
    assertLeadingSpace(0.5f, "Count", "7")
    assertLeadingSpace(1f, "Price", "15")
  }

  @Test
  @Config(qualifiers = "en-rUS-w360dp-h800dp-mdpi")
  fun shortTablesAndTwoLongColumnsFitAPortraitPhone() {
    val markdown = mutableStateOf("")
    showTable(markdown)

    for (rows in listOf(
      listOf(listOf("Kind", "Files", "Size"), listOf("Images", "1,204", "3.1 GB")),
      listOf(listOf("Team", "P", "W", "D", "L", "Pts"), listOf("Rovers", "10", "7", "2", "1", "23")),
      listOf(listOf("Step", "Result"), listOf(LONG_TEXT, "$LONG_TEXT Twice.")),
    )) {
      composeRule.runOnIdle { markdown.value = tableMarkdown(rows) }
      for (label in rows.flatten()) {
        assertWhole(label)
        assertEquals("$label wraps", label.startsWith(LONG_TEXT), textLayout(label).lineCount > 1)
      }
      assertEquals("cue on a table that fits", TABLE_BACKGROUND, tableEdge(LayoutDirection.Ltr))
    }
  }

  @Test
  @Config(qualifiers = "en-rUS-w360dp-h800dp-mdpi")
  fun wideTablesWrapLongTextAndMarkTheEdgeWhileColumnsRemain() {
    val direction = mutableStateOf(LayoutDirection.Ltr)
    val rows = listOf(listOf("Step", "First detail", "Second detail"), listOf("Copy", LONG_TEXT, "$LONG_TEXT Twice."))
    showTable(mutableStateOf(tableMarkdown(rows)), direction)

    for (value in LayoutDirection.entries) {
      composeRule.runOnIdle { direction.value = value }
      assertNotEquals("$value: no cue while columns remain", TABLE_BACKGROUND, tableEdge(value))
      val header = composeRule.onNodeWithText("First detail", useUnmergedTree = true).fetchSemanticsNode()
      val body = composeRule.onNodeWithText(LONG_TEXT, useUnmergedTree = true).fetchSemanticsNode()
      assertEquals("$value: one width per column", header.size.width, body.size.width)
      assertEquals("$value: column start", header.positionInRoot.x, body.positionInRoot.x, 0.5f)
      assertTrue("$value: long text must wrap", textLayout(LONG_TEXT).lineCount > 1)

      val scroller = composeRule.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange), useUnmergedTree = true)
      scroller.performSemanticsAction(SemanticsActions.ScrollBy) { it(1_000f, 0f) }
      assertWhole("Second detail")
      assertEquals("$value: cue after the last column", TABLE_BACKGROUND, tableEdge(value))
    }
  }

  @Test
  @Config(qualifiers = "en-rUS-w360dp-h800dp-mdpi")
  fun largeTextKeepsOrdinaryWordsWhole() {
    showTable(mutableStateOf(tableMarkdown(listOf(listOf("Kind", "Files"), listOf("Documents", "512")))), fontScale = 2f)

    val layout = textLayout("Documents")
    assertEquals(1, layout.lineCount)
    assertTrue("needs more than the standard column", layout.size.width > 134)
  }

  private fun showTable(
    markdown: State<String>,
    direction: State<LayoutDirection> = mutableStateOf(LayoutDirection.Ltr),
    fontScale: Float = 1f,
  ) {
    composeRule.setContent {
      ClawDesignTheme(dark = true) {
        CompositionLocalProvider(LocalLayoutDirection provides direction.value, LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
          key(direction.value) {
            Box(Modifier.width(304.dp).background(TABLE_BACKGROUND).testTag("reply")) {
              ChatMarkdown(text = markdown.value, textColor = Color.Transparent)
            }
          }
        }
      }
    }
  }

  private fun tableMarkdown(rows: List<List<String>>): String = (listOf(rows.first(), rows.first().map { "---" }) + rows.drop(1)).joinToString("\n") { it.joinToString(" | ", "| ", " |") }

  private fun assertWhole(label: String) {
    val cell = composeRule.onNodeWithText(label, useUnmergedTree = true).fetchSemanticsNode()
    assertEquals("$label is cut off", cell.size.width.toFloat(), cell.boundsInRoot.width, 0.5f)
  }

  private fun tableEdge(direction: LayoutDirection): Color {
    val pixels = composeRule.onNodeWithTag("reply").captureToImage().toPixelMap()
    return pixels[if (direction == LayoutDirection.Ltr) pixels.width - 4 else 3, 6]
  }

  private fun textLayout(label: String): TextLayoutResult {
    val results = mutableListOf<TextLayoutResult>()
    composeRule.onNodeWithText(label, useUnmergedTree = true).performSemanticsAction(SemanticsActions.GetTextLayoutResult) {
      assertTrue(it(results))
    }
    return results.single()
  }

  private fun assertLeadingSpace(
    fraction: Float,
    vararg labels: String,
  ) {
    for (label in labels) {
      val layout = textLayout(label)
      val left = layout.getLineLeft(0)
      val textWidth = layout.getLineRight(0) - left
      val freeSpace = layout.size.width - textWidth
      assertTrue("$label must have room for alignment", freeSpace > 2f)
      assertEquals("$label leading space", fraction * freeSpace, left, 1f)
    }
  }
}
