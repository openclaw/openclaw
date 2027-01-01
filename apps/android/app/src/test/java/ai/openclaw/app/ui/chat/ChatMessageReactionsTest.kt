package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPeer
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.gateway.MessageReactionSummaryIdentitiesItem
import ai.openclaw.app.ui.design.ClawDesignTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "en-rUS-w360dp-h800dp-mdpi")
class ChatMessageReactionsTest {
  @get:Rule val composeRule = createComposeRule()

  @Test
  fun oneMarkPerMessageListsEveryoneAndRemovesOnlyTheViewersReaction() {
    val actions = mutableListOf<Triple<String, String, Boolean>>()
    composeRule.setContent {
      ClawDesignTheme {
        Column {
          Message(entryId = "saved-prompt", role = "user", reactions = listOf(ownReaction), onReact = { id, emoji, remove -> actions += Triple(id, emoji, remove) })
          Message(entryId = "saved-reply", reactions = listOf(otherReaction), onReact = { id, emoji, remove -> actions += Triple(id, emoji, remove) })
          Message(entryId = "team-prompt", role = "user", peer = ChatPeer("blair", "Blair"), reactions = listOf(otherReaction.copy(emoji = "🎯")))
        }
      }
    }

    val teamMark = composeRule.onNodeWithContentDescription("Reactions: Alex 🎯").getUnclippedBoundsInRoot()
    assertTrue("$teamMark", teamMark.left >= 0.dp)
    composeRule.onNodeWithContentDescription("Reactions: Alex 🚀").performClick()
    composeRule.onNodeWithText("Alex").assertIsDisplayed().assert(hasClickAction().not())
    composeRule.onNodeWithContentDescription("Close").performClick()
    composeRule.onNodeWithContentDescription("Reactions: Alex 👍, Blair 👍, You 👍, Casey 👍").performClick()
    listOf("Alex", "Blair", "Casey").forEach { composeRule.onNodeWithText(it).assertExists() }
    composeRule.onNode(hasText("You") and hasClickAction()).performScrollTo().performClick()
    assertEquals(listOf(Triple("saved-prompt", "👍", true)), actions)
    composeRule.onNodeWithText("Alex").assertDoesNotExist()
  }

  @Test
  fun choosingAnotherEmojiReplacesTheViewersReaction() {
    val actions = mutableListOf<Triple<String, String, Boolean>>()
    composeRule.setContent {
      ClawDesignTheme { Message(reactions = listOf(ownReaction, ownReaction.copy(emoji = "👀")), onReact = { id, emoji, remove -> actions += Triple(id, emoji, remove) }) }
    }
    composeRule.onNodeWithContentDescription("Reactions:", substring = true).performClick()
    composeRule.onNodeWithContentDescription("React with 🎉").performClick()
    composeRule.onNodeWithContentDescription("Reactions:", substring = true).performClick()
    composeRule.onNodeWithContentDescription("Remove 👍").assertIsSelected().performClick()
    assertEquals(listOf(Triple("saved-reply", "🎉", false), Triple("saved-reply", "👍", true)), actions)
  }

  @Test
  fun losingPermissionLeavesTheOpenListReadable() {
    val writable = mutableStateOf(true)
    composeRule.setContent {
      ClawDesignTheme { Message(reactions = listOf(ownReaction), onReact = if (writable.value) ({ _, _, _ -> }) else null) }
    }
    composeRule.onNodeWithContentDescription("Reactions:", substring = true).performClick()
    composeRule.onNodeWithContentDescription("React with 🎉").assertExists()
    composeRule.runOnIdle { writable.value = false }
    composeRule.onNodeWithContentDescription("React with 🎉").assertDoesNotExist()
    composeRule.onNode(hasSetTextAction()).assertDoesNotExist()
    composeRule.onNodeWithText("You").assert(hasClickAction().not())
  }

  @Test
  @Config(qualifiers = "en-rUS-w640dp-h320dp-land-mdpi")
  fun customEntryRejectsSeveralEmojiAndAcceptsOneJoinedEmojiInAShortWindow() {
    val actions = mutableListOf<Triple<String, String, Boolean>>()
    composeRule.setContent {
      CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
        ClawDesignTheme {
          Message(
            content = listOf(ChatMessageContent(type = "file", fileName = "diagram.png")),
            onReact = { id, emoji, remove -> actions += Triple(id, emoji, remove) },
          )
        }
      }
    }
    composeRule
      .onNode(hasContentDescription("OpenClaw") and hasText("diagram.png"))
      .performSemanticsAction(SemanticsActions.OnLongClick) { it() }
    composeRule.onNodeWithText("Copy").assertDoesNotExist()
    composeRule.onNodeWithText("React").performScrollTo().performClick()
    composeRule.onNode(hasSetTextAction()).performTextReplacement("👍🎉")
    composeRule.onNodeWithContentDescription("Add reaction").performScrollTo().performClick()
    assertTrue(actions.isEmpty())
    composeRule.onNode(hasSetTextAction()).performTextReplacement("👩🏽‍💻")
    assertEquals(listOf(Triple("saved-reply", "👩🏽‍💻", false)), actions)
    composeRule.onNode(hasSetTextAction()).assertDoesNotExist()
  }

  @Test
  fun optimisticAndStreamingRowsNeverExposeReactions() {
    composeRule.setContent {
      ClawDesignTheme {
        Column {
          Message(entryId = null, role = "user", reactions = listOf(ownReaction), onReact = { _, _, _ -> })
          Message(live = true, reactions = listOf(otherReaction), onReact = { _, _, _ -> })
        }
      }
    }
    composeRule.onNodeWithContentDescription("Reactions:", substring = true).assertDoesNotExist()
    composeRule
      .onNode(hasContentDescription("You") and hasText("Saved reply"))
      .performSemanticsAction(SemanticsActions.OnLongClick) { it() }
    composeRule.onNodeWithText("React").assertDoesNotExist()
  }

  @Composable
  private fun Message(
    entryId: String? = "saved-reply",
    role: String = "assistant",
    peer: ChatPeer? = null,
    live: Boolean = false,
    content: List<ChatMessageContent> = listOf(ChatMessageContent(text = "Saved reply")),
    reactions: List<ChatReactionSummary> = emptyList(),
    onReact: ((String, String, Boolean) -> Unit)? = null,
  ) {
    ChatBubble(
      messageId = "local-$entryId",
      entryId = entryId,
      role = role,
      peer = peer,
      live = live,
      content = content,
      onReplyMessage = {},
      sessionActionsEnabled = false,
      onRewindMessage = {},
      onForkMessage = {},
      speechState = null,
      onToggleListen = { _, _ -> },
      inlineMediaPlaybackBlocked = false,
      inlineWidgetResolverReady = false,
      resolveInlineWidgetResource = { _, _ -> null },
      loadImageArtifact = { null },
      loadMediaArtifact = { _, _, _ -> null },
      reactions = reactions,
      reactionViewerId = "viewer",
      onReact = onReact,
    )
  }

  private val ownReaction =
    ChatReactionSummary(
      "👍",
      4,
      listOf(
        MessageReactionSummaryIdentitiesItem("alex", "Alex"),
        MessageReactionSummaryIdentitiesItem("blair", "Blair"),
        MessageReactionSummaryIdentitiesItem("viewer", "Viewer"),
        MessageReactionSummaryIdentitiesItem("casey", "Casey"),
      ),
    )
  private val otherReaction = ChatReactionSummary("🚀", 1, listOf(MessageReactionSummaryIdentitiesItem("alex", "Alex")))
}
