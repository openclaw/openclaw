package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.SessionDiffFile
import ai.openclaw.app.ui.design.ClawDesignTheme
import android.content.ClipboardManager
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "en-rUS-w390dp-h800dp-mdpi")
class SessionDiffContentTest {
  @get:Rule val composeRule = createComposeRule()

  @Test
  fun selectedLinesAreQuotedFromTheFileAndSideTheyWereTakenFrom() {
    val files =
      prepareSessionDiffFiles(
        listOf(
          SessionDiffFile("src/retry.ts", "modified", 2, 1, patch = "@@ -8,2 +8,3 @@\n-const retries = 1;\n+const retries = 3;\n+const delay = 5;\n export {};\n"),
          SessionDiffFile("assets/logo.png", "modified", 0, 0, binary = true),
        ),
      )
    var quoted = ""
    composeRule.setContent {
      ClawDesignTheme {
        Column(Modifier.fillMaxSize()) {
          ChatChangesContent(ChatChanges.Ready(files), "Uncommitted", "Uncommitted", onRetry = {}, onReference = { quoted = it }, initialPath = "/work/repo/src/retry.ts")
        }
      }
    }
    composeRule.onNodeWithText("Uncommitted · +2 −1").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("After, line 8: const retries = 3;").performClick()
    composeRule.onNodeWithContentDescription("After, line 9: const delay = 5;").performClick().assertIsSelected()
    composeRule.onNodeWithText("After · Lines 8–9").assertIsDisplayed()

    composeRule.onNodeWithText("Copy lines").performClick()
    val clipboard = RuntimeEnvironment.getApplication().getSystemService(ClipboardManager::class.java)
    assertEquals(
      "const retries = 3;\nconst delay = 5;",
      clipboard.primaryClip
        ?.getItemAt(0)
        ?.text
        .toString(),
    )
    composeRule.onNodeWithText("Quote lines").performClick()
    assertEquals("src/retry.ts:8-9 (After | Uncommitted)\n```ts\nconst retries = 3;\nconst delay = 5;\n```", quoted)

    composeRule.onNodeWithContentDescription("Before, line 8: const retries = 1;").performClick()
    composeRule.onNodeWithText("Before · Line 8").assertIsDisplayed()

    composeRule.onNodeWithContentDescription("assets/logo.png, file 2 of 2").performClick()
    composeRule.onNodeWithText("Binary file changed").assertIsDisplayed()
    composeRule.onNodeWithText("Copy patch").assertIsNotEnabled()
  }
}
