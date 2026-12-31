package ai.openclaw.app.ui.chat

import ai.openclaw.app.PendingAssistantAutoSend
import ai.openclaw.app.SessionCatalog
import ai.openclaw.app.SessionCatalogEntry
import ai.openclaw.app.SessionCatalogHost
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatHistoryAccess
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatPlanStep
import ai.openclaw.app.chat.ChatPlanStepStatus
import ai.openclaw.app.chat.ChatProgressCard
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatThinkingLevelOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

class ChatScreenTest {
  @Test
  fun thinkingGaugeSemanticsExposeEffortAndFastModeState() {
    val options = listOf("off", "medium").map { ChatThinkingLevelOption(id = it, label = it) }

    assertEquals(
      "Medium, Fast mode: On",
      chatThinkingChipStateDescription(fastMode = true, thinkingLevel = "medium", thinkingOptions = options),
    )
    assertEquals(
      "High, Fast mode: Off",
      chatThinkingChipStateDescription(fastMode = false, thinkingLevel = "high", thinkingOptions = emptyList()),
    )
  }

  @Test
  fun richAssistantContentKeepsRoomWhileUserBubblesReserveATrailingGutter() {
    assertEquals(1f, chatBubbleWidthFraction(isUser = false), 0.0001f)
    assertEquals(0.78f, chatBubbleWidthFraction(isUser = true), 0.0001f)
    assertEquals(24, CHAT_BUBBLE_CORNER_RADIUS_DP)
  }

  @Test
  fun detachedAttachmentsPreserveAudioVideoPrecedenceAndAssistantRuns() {
    val image = ChatMessageContent(type = "image")
    val file = ChatMessageContent(type = "file")
    val text = ChatMessageContent(text = "Between images")
    assertTrue(image.isDetachedChatAttachment())
    assertTrue(file.isDetachedChatAttachment())
    for (part in listOf(image, file)) {
      assertFalse(part.copy(mimeType = "audio/mpeg").isDetachedChatAttachment())
      assertFalse(part.copy(mimeType = "video/mp4").isDetachedChatAttachment())
    }
    assertEquals(listOf(listOf(image, file), listOf(text), listOf(image)), chatMessageContentGroups(listOf(image, file, text, image)))
  }

  @Test
  fun progressCardCompletionAndPausedPresentationFollowCurrentWork() {
    val note = ChatProgressCard(revision = 1, updatedAt = 1L, markdown = "note", steps = emptyList())
    val completed = note.copy(steps = listOf(ChatPlanStep("Done", ChatPlanStepStatus.Completed)))
    val paused = note.copy(steps = listOf(ChatPlanStep("Waiting", ChatPlanStepStatus.InProgress)))

    assertFalse(progressCardIsComplete(note, hasActiveRun = true))
    assertTrue(progressCardIsComplete(note, hasActiveRun = false))
    assertTrue(progressCardIsComplete(completed, hasActiveRun = true))
    assertFalse(progressCardIsComplete(paused, hasActiveRun = false))

    assertTrue(progressCardIsPaused(paused, activeRunCount = 0, session = null))
    assertFalse(progressCardIsPaused(paused, activeRunCount = 1, session = null))
    assertFalse(progressCardIsPaused(note, activeRunCount = 0, session = null))
    assertFalse(progressCardIsPaused(completed, activeRunCount = 0, session = null))
    val pending = note.copy(steps = listOf(ChatPlanStep("Later", ChatPlanStepStatus.Pending)))
    assertFalse(progressCardIsPaused(pending, activeRunCount = 0, session = null))

    val session = ChatSessionEntry(key = "agent:main:main", updatedAtMs = 2L, status = "done", startedAt = 2L, hasActiveSubagentRun = true)
    assertFalse(progressCardIsPaused(paused, activeRunCount = 0, session = session))
    assertTrue(progressCardIsPaused(paused, activeRunCount = 0, session = session.copy(hasActiveSubagentRun = false)))
    assertFalse(progressCardIsPaused(paused, activeRunCount = 1, session = session.copy(hasActiveSubagentRun = false)))
  }

  @Test
  fun fastModeControlRequiresSupportAndAnIdleConnectedChat() {
    fun enabled(
      supported: Boolean = true,
      writeAuthorized: Boolean = true,
      connected: Boolean = true,
      gatewayAvailable: Boolean = true,
      loading: Boolean = false,
      sending: Boolean = false,
      activeRun: Boolean = false,
      streaming: Boolean = false,
      settingsMutationPending: Boolean = false,
    ) = chatFastModeControlEnabled(supported, writeAuthorized, connected, gatewayAvailable, loading, sending, activeRun, streaming, settingsMutationPending)

    assertTrue(enabled())
    assertFalse(enabled(supported = false))
    assertFalse(enabled(writeAuthorized = false))
    assertFalse(enabled(connected = false))
    assertFalse(enabled(gatewayAvailable = false))
    assertFalse(enabled(loading = true))
    assertFalse(enabled(sending = true))
    assertFalse(enabled(activeRun = true))
    assertFalse(enabled(streaming = true))
    assertFalse(enabled(settingsMutationPending = true))
  }

  @Test
  fun onlyArchivedChatsAndLostWorkspacesReplaceTheComposer() {
    val session = ChatSessionEntry(key = "agent:main:dashboard:work", updatedAtMs = 1L)
    assertNull(chatBlock(session))
    assertEquals(ChatBlock.Archived, chatBlock(session.copy(archived = true, worktreeState = "unavailable")))
    assertEquals(ChatBlock.WorkspaceUnavailable, chatBlock(session.copy(worktreeState = "unavailable")))
    for (state in listOf("ready", "removed-snapshot", "removed-fresh")) assertNull(chatBlock(session.copy(worktreeState = state)))
  }

  @Test
  fun branchMessageCountReadsAsASentence() {
    assertEquals("1 message", branchMessageCountText(1))
    assertEquals("2 messages", branchMessageCountText(2))
  }

  @Test
  fun disclosureDoesNotReorderMixedUserContent() {
    val mixedContent =
      listOf(
        ChatMessageContent(type = "text", text = "a".repeat(701)),
        ChatMessageContent(type = "image", fileName = "photo.png", base64 = "AAAA"),
        ChatMessageContent(type = "text", text = "caption"),
      )

    assertFalse(shouldUseUserMessageDisclosure(isUser = true, content = mixedContent))
  }

  @Test
  fun realtimeTalkLaunchRequestsPermissionBeforeSetupOrStart() {
    assertEquals(
      ChatRealtimeTalkLaunch.RequestPermission,
      resolveChatRealtimeTalkLaunch(hasMicPermission = false, requiresSetup = true),
    )
    assertEquals(
      ChatRealtimeTalkLaunch.ShowSetupMessage,
      resolveChatRealtimeTalkLaunch(hasMicPermission = true, requiresSetup = true),
    )
    assertEquals(
      ChatRealtimeTalkLaunch.StartTalk,
      resolveChatRealtimeTalkLaunch(hasMicPermission = true, requiresSetup = false),
    )
  }

  @Test
  fun composerPrimaryActionSendsDraftsDuringRunsAndKeepsTalkStopIndependent() {
    assertEquals(
      ChatComposerPrimaryAction.Stop,
      resolveChatComposerPrimaryAction(talkActive = true, runActive = true, hasContent = true),
    )
    assertEquals(
      ChatComposerPrimaryAction.None,
      resolveChatComposerPrimaryAction(talkActive = true, runActive = false, hasContent = true),
    )
    assertEquals(
      ChatComposerPrimaryAction.Send,
      resolveChatComposerPrimaryAction(talkActive = false, runActive = true, hasContent = true),
    )
    assertEquals(
      ChatComposerPrimaryAction.Send,
      resolveChatComposerPrimaryAction(talkActive = false, runActive = false, hasContent = true),
    )
    assertEquals(
      ChatComposerPrimaryAction.Stop,
      resolveChatComposerPrimaryAction(talkActive = false, runActive = true, hasContent = false),
    )
    assertEquals(
      ChatComposerPrimaryAction.Talk,
      resolveChatComposerPrimaryAction(talkActive = false, runActive = false, hasContent = false),
    )
  }

  @Test
  fun resolvesPendingAssistantAutoSendOnlyWhenChatIsReady() {
    val owner = ChatComposerOwner(gatewayStableId = "gateway", agentId = "main", sessionKey = "agent:main:device")
    val pending = PendingAssistantAutoSend(prompt = "  summarize mail  ", owner = owner)
    assertNull(
      resolvePendingAssistantAutoSend(
        pending = pending,
        currentOwner = owner,
        healthOk = false,
        pendingRunCount = 0,
      ),
    )
    assertNull(
      resolvePendingAssistantAutoSend(
        pending = pending,
        currentOwner = owner,
        healthOk = true,
        pendingRunCount = 1,
      ),
    )
    assertNull(
      resolvePendingAssistantAutoSend(
        pending = pending,
        currentOwner = owner.copy(sessionKey = "agent:main:other"),
        healthOk = true,
        pendingRunCount = 0,
      ),
    )
    assertEquals(
      pending,
      resolvePendingAssistantAutoSend(
        pending = pending,
        currentOwner = owner,
        healthOk = true,
        pendingRunCount = 0,
      ),
    )
  }

  @Test
  fun healthyEmptyChatShowsStarterStateOnlyOnceItsHistoryLoaded() {
    fun state(
      loading: Boolean,
      access: ChatHistoryAccess,
      healthOk: Boolean = true,
    ) = emptyChatState(historyLoading = loading, historyAccess = access, healthOk = healthOk, gatewayOffline = false)

    assertEquals(EmptyChatState.Ready, state(loading = false, ChatHistoryAccess.Loaded))
    assertEquals(EmptyChatState.Ready, state(loading = true, ChatHistoryAccess.Loaded))
    assertEquals(EmptyChatState.Loading, state(loading = true, ChatHistoryAccess.Unknown))
    assertEquals(EmptyChatState.Loading, state(loading = true, ChatHistoryAccess.Refused, healthOk = false))
    assertEquals(EmptyChatState.HistoryUnavailable, state(loading = false, ChatHistoryAccess.Unknown))
    assertEquals(EmptyChatState.HistoryUnavailable, state(loading = false, ChatHistoryAccess.Refused, healthOk = false))
    assertEquals(EmptyChatState.NotReady, state(loading = false, ChatHistoryAccess.Unknown, healthOk = false))
    assertEquals(EmptyChatState.NotReady, state(loading = false, ChatHistoryAccess.Loaded, healthOk = false))
  }

  @Test
  fun headerSessionTitleNeverExposesRoutingKeys() {
    assertEquals("New chat", chatHeaderSessionTitle(session = null) { "New chat" })
    assertEquals(
      "New chat",
      chatHeaderSessionTitle(ChatSessionEntry(key = "agent:main:main", updatedAtMs = null)) { "New chat" },
    )
    assertEquals(
      "Release planning",
      chatHeaderSessionTitle(
        ChatSessionEntry(
          key = "agent:main:thread-1",
          updatedAtMs = null,
          displayName = "Release planning",
        ),
      ) {
        "New chat"
      },
    )
  }

  @Test
  fun headerProjectLabelComesOnlyFromTheMatchingCatalogSession() {
    val matching =
      SessionCatalogEntry(
        catalogId = "codex",
        hostId = "local",
        threadId = "thread-1",
        cwd = "/root/openclaw",
        status = "idle",
        archived = false,
        sessionKey = "agent:main:thread-1",
        canContinue = true,
      )
    val catalog =
      SessionCatalog(
        id = "codex",
        label = "Codex",
        hosts =
          listOf(
            SessionCatalogHost(
              hostId = "local",
              label = "Local",
              connected = true,
              sessions = listOf(matching),
            ),
          ),
      )

    assertEquals("openclaw", chatHeaderProjectLabel("agent:main:thread-1", listOf(catalog)))
    assertNull(chatHeaderProjectLabel("agent:main:other", listOf(catalog)))
    assertNull(chatHeaderProjectLabel("", listOf(catalog)))
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class ChatUserMessageDisclosurePolicyTest {
  @Test
  fun longUserMessagesProduceABoundedPlainTextPreview() {
    assertNull(ChatUserMessageDisclosurePolicy.collapsedPreview("Short prompt"))
    assertNull(ChatUserMessageDisclosurePolicy.collapsedPreview(List(12) { "line" }.joinToString("\n")))
    assertNull(ChatUserMessageDisclosurePolicy.collapsedPreview("a".repeat(700)))
    assertEquals(
      List(12) { "line" }.joinToString("\n") + "…",
      ChatUserMessageDisclosurePolicy.collapsedPreview(List(13) { "line" }.joinToString("\n")),
    )
    assertEquals(
      "a".repeat(700) + "…",
      ChatUserMessageDisclosurePolicy.collapsedPreview("a".repeat(701)),
    )
  }

  @Test
  fun collapsedPreviewDisplaysTwelveRowsAcrossLineEndings() {
    val rows = List(12) { "- x" }
    for ((sourceBreak, displayBreak) in listOf("\r" to "\n", "\r\n" to "\r\n")) {
      val source = rows.joinToString(sourceBreak)
      assertNull(ChatUserMessageDisclosurePolicy.collapsedPreview(source))
      assertEquals(
        rows.joinToString(displayBreak) + "…",
        ChatUserMessageDisclosurePolicy.collapsedPreview("$source$sourceBreak- x"),
      )
    }

    val mixed = rows.joinToString("\n").replaceFirst("\n", "\r")
    assertEquals(rows.joinToString("\n") + "…", ChatUserMessageDisclosurePolicy.collapsedPreview("$mixed\n- x"))
  }

  @Test
  fun characterLimitPreservesWholeGraphemes() {
    for (cluster in listOf("👍🏽", "🇳🇿", "👩‍👩‍👧‍👦", "e\u0301")) {
      val exactFit = "a".repeat(700 - cluster.length) + cluster
      assertNull(ChatUserMessageDisclosurePolicy.collapsedPreview(exactFit))
      assertEquals("$exactFit…", ChatUserMessageDisclosurePolicy.collapsedPreview(exactFit + "x"))

      for (included in 1 until cluster.length) {
        val prefix = "a".repeat(700 - included)
        assertEquals("$prefix…", ChatUserMessageDisclosurePolicy.collapsedPreview(prefix + cluster))
      }
    }
  }
}
