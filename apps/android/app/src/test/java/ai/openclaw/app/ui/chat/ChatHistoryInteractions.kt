package ai.openclaw.app.ui.chat

import androidx.compose.ui.test.SemanticsNodeInteractionsProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick

internal fun SemanticsNodeInteractionsProvider.retryOlderMessages() {
  onNodeWithText("Could not load messages. Try again.").assertIsDisplayed()
  onNodeWithText("Load older messages").assertIsDisplayed().assertIsEnabled().performClick()
}
