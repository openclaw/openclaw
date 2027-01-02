package ai.openclaw.app.ui

import ai.openclaw.app.GatewayCronJobDetail
import ai.openclaw.app.i18n.NativeStringResources
import ai.openclaw.app.parseGatewayCronJobDetail
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.core.os.LocaleListCompat
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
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
@Config(sdk = [34], qualifiers = "w1000dp-h1000dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CronDeletionIdentityTest {
  @get:Rule
  val composeRule = createComposeRule()

  @Before
  fun setUp() {
    NativeStringResources.install(RuntimeEnvironment.getApplication())
    NativeStringResources.setApplicationLocales(LocaleListCompat.forLanguageTags("en"))
  }

  @After
  fun tearDown() {
    NativeStringResources.setApplicationLocales(LocaleListCompat.getEmptyLocaleList())
  }

  @Test
  fun confirmationNamesTheAutomationAndOnlyDeletesOnConfirm() {
    val job = automation("d76e4c30-3d24-4ad2-8d01-fda4eab3b104", "Daily report")
    var deleted = 0
    var dismissed = 0
    composeRule.setContent {
      ClawDesignTheme { CronDeleteDialog(job, running = false, nameRepeats = true, gatewayName = "Studio", onDelete = { deleted++ }, onDismiss = { dismissed++ }) }
    }

    inDialog("Delete Daily report?").assertIsDisplayed()
    inDialog(job.id).assertIsDisplayed()
    inDialog("This permanently removes the automation and its schedule from Studio.").assertIsDisplayed()
    inDialog("Cancel").performClick()
    assertEquals(0 to 1, deleted to dismissed)
    inDialog("Delete").performClick()
    assertEquals(1, deleted)
  }

  @Test
  fun aRunningAutomationCannotBeDeleted() {
    val job = automation("7c9b6d8e-0e4c-4a53-b93f-7cf58aac6f76", "Check links")
    composeRule.setContent {
      ClawDesignTheme { CronDeleteDialog(job, running = true, nameRepeats = false, gatewayName = "Studio", onDelete = {}, onDismiss = {}) }
    }

    inDialog("Check links is running").assertIsDisplayed()
    inDialog("Delete").assertDoesNotExist()
  }

  private fun inDialog(text: String): SemanticsNodeInteraction = composeRule.onNode(hasText(text) and hasAnyAncestor(isDialog()))

  private fun automation(
    id: String,
    name: String,
  ): GatewayCronJobDetail {
    val payload =
      Json.parseToJsonElement(
        """
        {
          "id": "$id",
          "name": "$name",
          "enabled": true,
          "createdAtMs": 1000,
          "updatedAtMs": 2000,
          "sessionTarget": "isolated",
          "wakeMode": "now",
          "schedule": { "kind": "every", "everyMs": 60000 },
          "payload": { "kind": "agentTurn", "message": "Write a synthetic report." },
          "state": {}
        }
        """.trimIndent(),
      )
    return requireNotNull(parseGatewayCronJobDetail(payload.jsonObject))
  }
}
