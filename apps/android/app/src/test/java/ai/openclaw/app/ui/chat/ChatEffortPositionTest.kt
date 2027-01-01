package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatThinkingLevelOption
import androidx.compose.ui.unit.LayoutDirection
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatEffortPositionTest {
  private val options =
    listOf("off", "low", "medium", "high", "xhigh").map { id ->
      ChatThinkingLevelOption(id = id, label = id)
    }

  @Test
  fun advertisedLevelsShareOneEvenSliderScale() {
    val expectedFractions = listOf(0f, 0.25f, 0.5f, 0.75f, 1f)

    options.forEachIndexed { index, option ->
      val position = resolveChatEffortPosition(option.id, options)

      assertTrue(position.anchored)
      assertEquals(index, position.optionIndex)
      assertEquals(expectedFractions[index], position.fraction)
    }
  }

  @Test
  fun unadvertisedLevelHasNoSliderPosition() {
    val position = resolveChatEffortPosition("future-effort", options)

    assertFalse(position.anchored)
    assertEquals(-1, position.optionIndex)
    assertNull(position.fraction)
  }

  @Test
  fun rtlMirrorsEveryVisualStop() {
    val fractions = chatEffortStopFractions(options.size)

    assertEquals(fractions, fractions.map { fraction -> chatEffortVisualFraction(fraction, LayoutDirection.Ltr) })
    assertEquals(fractions.reversed(), fractions.map { fraction -> chatEffortVisualFraction(fraction, LayoutDirection.Rtl) })
  }
}
