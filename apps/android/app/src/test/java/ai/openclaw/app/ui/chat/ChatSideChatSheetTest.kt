package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatHistoryPosition
import ai.openclaw.app.chat.ChatMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatSideChatSheetTest {
  @Test
  fun retiredVisitKeepsUnsentTextOnlyInMemoryUnderItsOwnSession() {
    val drafts = ChatComposerTextDraftStore()
    val parent = ChatComposerOwner("gateway", "agent", "parent")
    val child = parent.copy(sessionKey = "child")
    drafts[parent] = "parent draft"
    drafts.retainSideChatDraft(child, "unsent question")
    drafts.retainSideChatDraft(child, "stale")
    assertEquals("parent draft", drafts[parent])
    assertEquals("unsent question", drafts[child])
    assertFalse(drafts.snapshot().contains("unsent question"))
    drafts.removeOwners { it == child }
    assertEquals("", drafts[child])
  }

  @Test
  fun dismissedSendKeepsItsIdentityAndNeverCheckpointsPrivateInputOnRetry() {
    val owner = ChatComposerOwner("gateway", "agent", "child")
    val state = ChatComposerStateStore()
    val draft = SideChatDraft("private input")
    val sent = requireNotNull(draft.beginSend())
    val id = requireNotNull(draft.commandId)
    state.textDrafts.retainSideChatDraft(owner, sent, id)
    val retry = requireNotNull(state.beginSend(owner).request)
    assertEquals(id, retry.commandId)
    assertFalse(state.textDrafts.snapshot().contains(sent))
    state.completeSend(retry, accepted = false)
    state.acknowledgeSendAdmission(owner, id)
    assertEquals(sent, state.textDrafts[owner])
    assertFalse(state.textDrafts.snapshot().contains(sent))
    state.textDrafts[owner] = "edited input"
    val edited = requireNotNull(state.beginSend(owner).request)
    assertFalse(id == edited.commandId)
    assertFalse(state.textDrafts.snapshot().contains("edited input"))
  }

  @Test
  fun collapseOnlyExcludesExplicitlyInheritedMessagesAndKeepsTheOriginalOrder() {
    val live = ChatMessage("live", "assistant", emptyList(), null)
    val inherited = live.copy(id = "parent", displayPosition = ChatHistoryPosition("parent", 1, inherited = true))
    val child = live.copy(id = "child", displayPosition = ChatHistoryPosition("child", 2))
    val history = listOf(inherited, child, live)
    assertEquals(listOf(child, live), sideChatVisibleMessages(history, showContext = false))
    assertSame(history, sideChatVisibleMessages(history, showContext = true))
  }

  @Test
  fun refusedInitialQuestionIsKeptForManualRetryWithoutAutoSendingAgain() {
    val draft = SideChatDraft("Question")
    assertTrue(draft.initialPending)
    val sent = requireNotNull(draft.beginSend())
    assertNull(draft.beginSend())
    draft.complete(sent, accepted = false)
    assertTrue(draft.refused)
    assertFalse(draft.initialPending)
    assertEquals("Question", draft.text)
    draft.complete(requireNotNull(draft.beginSend()), accepted = true)
    assertFalse(draft.refused)
    assertEquals("", draft.text)
    assertFalse(draft.initialPending)
  }

  @Test
  fun editsCancelPendingAutoSendAndSurviveAcceptanceOfEarlierText() {
    val draft = SideChatDraft("Question")
    draft.edit("Revised")
    assertFalse(draft.initialPending)
    val sent = requireNotNull(draft.beginSend())
    draft.edit("Follow-up")
    draft.complete(sent, accepted = true)
    assertEquals("Follow-up", draft.text)
    assertFalse(SideChatDraft("  ").initialPending)
  }
}
