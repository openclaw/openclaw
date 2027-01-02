package ai.openclaw.app.ui

import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.core.os.LocaleListCompat
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "fr-rFR-w320dp-h800dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SidebarCollapsibleHeaderTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Test
  fun headerAnnouncesItsStateAndTheRequestItHides() {
    NativeStringResources.install(RuntimeEnvironment.getApplication())
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("fr"))
    val expanded = mutableStateOf(false)
    var toggleCount = 0
    val attention =
      SidebarAttention(
        requests = listOf(SidebarAttentionRequest(SidebarAttentionKind.Question, "question", "agent:main:test", "Choose a test device", 1, 1L)),
        gatewayStableId = "synthetic-gateway",
      )
    try {
      composeRule.setContent {
        ClawDesignTheme {
          Column(Modifier.width(280.dp).verticalScroll(rememberScrollState())) {
            SidebarCollapsibleHeader(
              label = nativeString("Recent"),
              expanded = expanded.value,
              request = if (expanded.value) null else attention,
              onClick = {
                toggleCount++
                expanded.value = !expanded.value
              },
            )
          }
        }
      }
      val header = composeRule.onNodeWithText(nativeString("Recent"))
      val collapsed = nativeString("Collapsed")
      val open = nativeString("Expanded")
      assertEquals("Réduit", collapsed)
      assertEquals("Développé", open)
      val waiting = "$collapsed, ${attention.status}"
      header.assertHasClickAction().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, waiting))
      header.performClick().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, open))
      header.performClick().assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, waiting))
      composeRule.runOnIdle { assertEquals(2, toggleCount) }
    } finally {
      NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
    }
  }
}
