package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.gateway.QuestionAnswers
import ai.openclaw.app.gateway.QuestionRecord
import androidx.compose.runtime.saveable.SaverScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatReaderScrollControllerTest {
  @Test
  fun initialHistoryRestoresLatestContentAtLiveEdge() {
    val timeline = timeline(user("user-1"), assistant("assistant-1"))

    val transition = initialChatReaderTransition(timeline)

    assertEquals(timeline.latestContentIndex, transition.scrollIndex)
    assertFalse(transition.animated)
    assertEquals(ChatScrollFollowTarget.LatestContent, transition.state.followTarget)
    assertFalse(transition.state.hasNewerContent)
    assertEquals("user-1", transition.state.latestUserMessageId)
  }

  @Test
  fun userAtLiveEdgeRemainsAtLiveEdgeWhenRemoteReplyArrives() {
    val initial = initialChatReaderTransition(timeline(user("user-1")))
    val replied = timeline(user("user-1"), assistant("assistant-1"))

    val transition = initial.state.onTimelineChanged(replied)

    assertEquals(ChatScrollFollowTarget.LatestContent, initial.state.followTarget)
    assertFalse(initial.state.hasNewerContent)
    assertEquals(replied.latestContentIndex, transition.scrollIndex)
    assertEquals(ChatScrollFollowTarget.LatestContent, transition.state.followTarget)
    assertFalse(transition.state.hasNewerContent)
  }

  @Test
  fun contentAfterManualDeparturePreservesPositionAndOffersJump() {
    val before = initialChatReaderTransition(timeline(user("user-1"), assistant("assistant-1"))).state
    val readerMoved = before.onViewportChanged(index = 3, offset = 50, timeline = timeline(user("user-1")), targetTolerancePx = 24)

    val transition = readerMoved.onTimelineChanged(timeline(user("user-1"), assistant("assistant-2")))

    assertNull(transition.scrollIndex)
    assertTrue(transition.state.hasNewerContent)
  }

  @Test
  fun olderPrependAndRemoteUserTurnPreserveSavedReadingAnchor() {
    val prompt = user("prompt")
    val reply = assistant("reply")
    val before = timeline(prompt, reply)
    val reading =
      initialChatReaderTransition(before, "gateway|agent|session").state.copy(
        followTarget = null,
        readingItemKey = "message:reply",
        readingOffset = 37,
      )
    val prepended = timeline(user("older"), prompt, reply)
    val older = reading.onTimelineChanged(prepended)
    assertEquals(before.latestContentVersion, prepended.latestContentVersion)
    assertNull(older.scrollIndex)
    assertFalse(older.state.hasNewerContent)
    val saver = createChatReaderStateSaver("gateway|agent|session")
    val saved = with(saver) { SaverScope { true }.save(older.state) }
    val restored = requireNotNull(saver.restore(requireNotNull(saved)))
    val remote = restored.onTimelineChanged(timeline(user("older"), prompt, reply, user("remote")))
    assertNull(remote.scrollIndex)
    assertNull(remote.state.followTarget)
    assertTrue(remote.state.hasNewerContent)
    assertEquals("message:reply", remote.state.readingItemKey)
    assertEquals(37, remote.state.readingOffset)
    val explicit = remote.state.jumpToLatest(timeline(prompt, reply, user("remote")))
    assertEquals(0, explicit.scrollIndex)
    assertNull(explicit.state.readingItemKey)
  }

  @Test
  fun newUserTurnFollowsLatestContentWhileStreaming() {
    val previous = initialChatReaderTransition(timeline(assistant("assistant-1"))).state
    val active = activeTimeline(user("user-1"), stream = null)

    val newTurn = previous.onTimelineChanged(active)
    val streaming = activeTimeline(user("user-1"), stream = "reply")
    val streamUpdate = newTurn.state.onTimelineChanged(streaming)

    assertEquals(ChatScrollFollowTarget.LatestContent, newTurn.state.followTarget)
    assertEquals(active.latestContentIndex, newTurn.scrollIndex)
    assertTrue(newTurn.animated)
    assertFalse(newTurn.state.hasNewerContent)
    assertEquals(streaming.latestContentIndex, streamUpdate.scrollIndex)
    assertFalse(streamUpdate.state.hasNewerContent)
  }

  @Test
  fun completedReplyKeepsReopenedReaderAtLiveEdge() {
    val active = activeTimeline(user("user-1"), stream = "reply")
    val followingPrompt = initialChatReaderTransition(active).state
    val finished = timeline(user("user-1"), assistant("assistant-1"))

    val transition = followingPrompt.onTimelineChanged(finished)

    assertEquals(finished.latestContentIndex, transition.scrollIndex)
    assertFalse(transition.state.hasNewerContent)
    assertEquals(ChatScrollFollowTarget.LatestContent, transition.state.followTarget)
  }

  @Test
  fun removedOptimisticPromptPreservesPositionWithoutOfferingJump() {
    val active =
      prepareChatHistory(listOf(user("user-old"), assistant("assistant-old"), user("user-optimistic")), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
        pendingRunCount = 1,
        pendingToolCalls = emptyList(),
        streamingAssistantText = null,
      )
    val followingPrompt = initialChatReaderTransition(active).state
    val rejected = timeline(user("user-old"), assistant("assistant-old"))

    val transition = followingPrompt.onTimelineChanged(rejected)

    assertNull(transition.scrollIndex)
    assertNull(transition.state.followTarget)
    assertFalse(transition.state.hasNewerContent)
    assertEquals("user-old", transition.state.latestUserMessageId)
  }

  @Test
  fun firstUserTurnAfterAssistantOnlyHistoryFollowsLatestContent() {
    val previous = initialChatReaderTransition(timeline(assistant("assistant-1"))).state
    val active = activeTimeline(user("user-1"), stream = null)

    val transition = previous.onTimelineChanged(active)

    assertEquals(active.latestContentIndex, transition.scrollIndex)
    assertEquals(ChatScrollFollowTarget.LatestContent, transition.state.followTarget)
    assertEquals("user-1", transition.state.latestUserMessageId)
  }

  @Test
  fun liveEdgeClearsNewerContentAndJumpFollowsLatest() {
    val timeline = activeTimeline(user("user-1"), stream = "reply")
    val waiting = ChatReaderState(initialized = true, hasNewerContent = true, latestUserMessageId = "user-1")

    val atLiveEdge = waiting.onViewportChanged(index = 0, offset = 20, timeline = timeline, targetTolerancePx = 24)
    val jump = waiting.jumpToLatest(timeline)

    assertFalse(atLiveEdge.hasNewerContent)
    assertEquals(0, jump.scrollIndex)
    assertTrue(jump.animated)
    assertFalse(jump.state.hasNewerContent)
  }

  @Test
  fun manualDepartureOffersJumpWithoutResumingFollowing() {
    val timeline = activeTimeline(user("user-1"), stream = "reply")
    val following =
      ChatReaderState(
        initialized = true,
        followTarget = ChatScrollFollowTarget.ReadAnchor,
        hasNewerContent = false,
        latestUserMessageId = "user-1",
      )

    val moved =
      following.onViewportChanged(
        index = checkNotNull(timeline.readAnchorIndex),
        offset = 0,
        timeline = timeline,
        targetTolerancePx = 24,
      )

    assertNull(moved.followTarget)
    assertTrue(moved.hasNewerContent)
  }

  @Test
  fun emptyTimelineCanResetReaderStateBeforeSameSessionReload() {
    val previous = ChatReaderState(initialized = true, hasNewerContent = true, latestUserMessageId = "old")

    val reset = previous.onTimelineChanged(emptyTimeline()).state
    val reloaded = initialChatReaderTransition(timeline(user("new")))

    assertFalse(reset.initialized)
    assertFalse(reset.hasNewerContent)
    assertEquals("new", reloaded.state.latestUserMessageId)
  }

  @Test
  fun emptyBootstrapTimelinePreservesRestoredReaderState() {
    val restored =
      ChatReaderState(
        initialized = true,
        hasNewerContent = true,
        latestUserMessageId = "old",
        latestContentVersion = "old-version",
      )

    val loading = restored.onTimelineChanged(emptyTimeline(), historyLoading = true)

    assertEquals(restored, loading.state)
    assertNull(loading.scrollIndex)
  }

  @Test
  fun savedReaderStateRestoresViewportIntent() {
    val timeline = timeline(user("user-1"), assistant("assistant-1"))
    val state =
      ChatReaderState(
        initialized = true,
        followTarget = ChatScrollFollowTarget.ReadAnchor,
        hasNewerContent = true,
        latestUserMessageId = "user-1",
        latestContentVersion = timeline.latestContentVersion,
      )
    val saver = createChatReaderStateSaver()
    val saved = with(saver) { SaverScope { true }.save(state) }

    val restored = saver.restore(requireNotNull(saved))

    assertEquals(state, restored)
  }

  @Test
  fun savedReaderStateDoesNotRestoreIntoAnotherSession() {
    val state =
      ChatReaderState(
        ownerSessionKey = "session-old",
        initialized = true,
        followTarget = ChatScrollFollowTarget.LatestContent,
      )
    val saved = with(createChatReaderStateSaver("session-old")) { SaverScope { true }.save(state) }

    val restored = createChatReaderStateSaver("session-new").restore(requireNotNull(saved))

    assertEquals(ChatReaderState(ownerSessionKey = "session-new"), restored)
  }

  @Test
  fun aGatewayNameAndSessionContainingPipesCannotShareNewReaderState() {
    val first = listOf("_openclaw-gw._tcp.|local.|Lab", "main", "agent:main:x|main|agent:main:y")
    val second = listOf("_openclaw-gw._tcp.|local.|Lab|main|agent:main:x", "main", "agent:main:y")
    val legacy = first.joinToString("|")
    assertEquals(legacy, second.joinToString("|"))
    val owner = chatReaderOwnerKey(first)
    val other = chatReaderOwnerKey(second)
    assertNotEquals(owner, other)
    val saver = createChatReaderStateSaver(owner, legacy)
    val state = ChatReaderState(ownerSessionKey = owner, initialized = true, readingItemKey = "message:old", readingOffset = 40)
    val saved = checkNotNull(with(saver) { SaverScope { true }.save(state) })
    assertEquals(state, saver.restore(saved))
    assertEquals(ChatReaderState(ownerSessionKey = other), createChatReaderStateSaver(other, legacy).restore(saved))
    val old = listOf(true, legacy, true, "", false, false, "", false, "", false, "", "message:old", 40)
    assertEquals(state, saver.restore(old))
    assertEquals(ChatReaderState(ownerSessionKey = owner), createChatReaderStateSaver(owner, "another").restore(old))
  }

  @Test
  fun olderSnapshotsStillRestoreTheReadingKeyAndOffset() {
    val saver = createChatReaderStateSaver("session")
    val original = listOf(true, "session", true, "", false, false, "", false, "", false, "", "message:old", 40)
    val expected = ChatReaderState(ownerSessionKey = "session", initialized = true, readingItemKey = "message:old", readingOffset = 40)

    val legacy = requireNotNull(saver.restore(original))
    val loaded = timeline(user("regenerated", text = "restored"))
    assertEquals(expected, legacy)
    assertEquals(-1, loaded.readingIndex(legacy))
    assertNull(legacy.onMissingReadingItem(loaded).scrollIndex)
    val withVersion = requireNotNull(saver.restore(original + "content"))
    assertEquals(expected.copy(readingItemVersion = "content"), withVersion)
    assertEquals(loaded.latestContentIndex, withVersion.onMissingReadingItem(loaded).scrollIndex)
  }

  @Test
  fun missingLegacyRowDoesNotReuseANumericIndexAfterNewContentArrives() {
    val saver = createChatReaderStateSaver("session")
    val original = listOf(true, "session", true, "", true, false, "", false, "", true, "old-tail", "message:old", 40)
    val legacy = requireNotNull(saver.restore(original))
    val loaded = timeline(user("regenerated"), assistant("new"))
    assertEquals(-1, loaded.readingIndex(legacy))
    assertEquals(loaded.latestContentIndex, legacy.onMissingReadingItem(loaded).scrollIndex)
  }

  private fun ChatTimeline.recreateReader(state: ChatReaderState): ChatReaderState {
    val saver = createChatReaderStateSaver("session") { this }
    val saved = requireNotNull(with(saver) { SaverScope { true }.save(state) })
    return requireNotNull(saver.restore(saved))
  }

  private fun ChatTimeline.restoreAt(messageId: String): ChatReaderState =
    recreateReader(
      ChatReaderState(
        ownerSessionKey = "session",
        initialized = true,
        readingItemKey = "message:$messageId",
        readingOffset = 40,
      ),
    )

  @Test
  fun savedPlaceFindsItsMessageInANewProcess() {
    val before =
      timeline(user("user-1"), assistant("before", text = "answer").copy(entryId = "entry"), user("user-2"))
    val restored = before.restoreAt("before")
    val cached = timeline(user("user-1"), assistant("cached", text = "answer"), user("user-2"))
    val loaded =
      timeline(user("user-1"), assistant("loaded", text = "answer").copy(entryId = "entry"), user("user-2"))

    assertEquals("message:cached", chatTimelineItemKey(cached.items[cached.readingIndex(restored)]))
    assertEquals("message:loaded", chatTimelineItemKey(loaded.items[loaded.readingIndex(restored)]))
    assertEquals(-1, timeline(user("user-2")).readingIndex(restored))
  }

  @Test
  fun savingAgainWhilePagingDoesNotAdoptAnotherReplyEntry() {
    val saved = timeline(assistant("cached", "Done")).restoreAt("cached")
    val newer = timeline(user("new-prompt"), assistant("cached", "Done").copy(entryId = "new-entry"))
    assertEquals(saved, newer.recreateReader(saved))
  }

  @Test
  fun aFoldedClippedReplyNeedsAConfirmedOldestBoundary() {
    val saved = timeline(assistant("cached", "Done")).restoreAt("cached")
    val work = assistant("other", "Done").copy(phase = "commentary", entryId = "other-entry")
    val history = prepareChatHistory(listOf(user("prompt"), work, assistant("report").copy(phase = "final_answer")), "session", "session")
    val timeline = history.buildTimeline(0, emptyList(), null)
    val summary = timeline.items.filterIsInstance<ChatTimelineItem.WorkedSummary>().single()
    assertNull(history.foldedReadingItem(saved))
    assertEquals(summary.disclosureKey, history.foldedReadingItem(saved, olderComplete = true))
  }

  @Test
  fun foldedRepliesCountWhenCheckingForAnAmbiguousClippedReply() {
    val saved = timeline(assistant("cached", "Done")).restoreAt("cached")
    val loaded =
      timeline(
        user("old-prompt"),
        assistant("older", "Done").copy(phase = "commentary", entryId = "old-entry"),
        assistant("report").copy(phase = "final_answer"),
        user("new-prompt"),
        assistant("newer", "Done").copy(entryId = "new-entry"),
      )
    assertTrue(loaded.items.any { it is ChatTimelineItem.WorkedSummary })
    assertFalse(loaded.items.any { chatTimelineItemKey(it) == "message:older" })
    assertEquals(-1, loaded.readingIndex(saved, olderComplete = true))
  }

  @Test
  fun aStandaloneToolRowKeepsItsPlaceWhenTheCachedKeyIsReplaced() {
    fun toolHistory(
      id: String,
      entryId: String?,
    ): ChatTimeline {
      val content = ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity("call-1", "read", "file", null, false))
      val prompt = user("prompt-$id", text = "Read the file").copy(entryId = entryId?.let { "prompt-$it" })
      val tool = ChatMessage(id, "assistant", listOf(content), 12L, entryId = entryId, runId = "run-1")
      return prepareChatHistory(listOf(prompt, tool), "agent:main:notes", "agent:main:main").buildTimeline(0, emptyList(), null)
    }
    val cached = toolHistory("cached", null)
    val live = toolHistory("live", "entry-12")
    val key = chatTimelineItemKey(cached.items.first())
    assertTrue(cached.items.first() is ChatTimelineItem.ToolActivity)
    assertNotEquals(key, chatTimelineItemKey(live.items.first()))
    val state = ChatReaderState(ownerSessionKey = "session", initialized = true, readingItemKey = key, readingOffset = 12)
    assertEquals(0, live.readingIndex(cached.recreateReader(state)))
    val canonical = live.recreateReader(state.copy(readingItemKey = chatTimelineItemKey(live.items.first())))
    assertEquals(-1, toolHistory("changed", "unrelated").readingIndex(canonical))
  }

  @Test
  fun toolGroupRetainsItsSavedMemberWhenAnOlderCallIsPrepended() {
    fun call(key: String) =
      ChatMessage(
        key,
        "assistant",
        listOf(ChatMessageContent(type = "toolCall", toolActivity = ChatToolActivity(key, "read", "file", null, false))),
        12L,
        entryId = key,
        runId = "same-run",
      )
    val initial = prepareChatHistory(listOf(call("second")), "agent:main:notes", "agent:main:main").buildTimeline(0, emptyList(), null)
    val state = ChatReaderState(ownerSessionKey = "session", initialized = true, readingItemKey = chatTimelineItemKey(initial.items.single()))
    val saved = initial.recreateReader(state)
    val extended = listOf(user("earlier"), call("first"), call("second"))
    val loaded = prepareChatHistory(extended, "agent:main:notes", "agent:main:main").buildTimeline(0, emptyList(), null)
    assertEquals(0, loaded.readingIndex(saved))
    assertTrue(loaded.items.first() is ChatTimelineItem.ToolActivity)
  }

  @Test
  fun jumpDuringRestoreFollowsTheDisplayedTurnInsteadOfTheExpiredOne() {
    val old = timeline(user("earlier"), assistant("earlier-response"))
    val shown = timeline(user("current"), assistant("current-response"))
    val paused = old.restoreAt("earlier-response").copy(latestUserMessageVersion = old.latestUserMessageVersion)
    val jumped = paused.jumpToLatest(shown).state
    assertEquals(shown.latestContentVersion, jumped.latestContentVersion)
    assertEquals(shown.latestUserMessageVersion, jumped.latestUserMessageVersion)
    assertEquals(ChatScrollFollowTarget.LatestContent, jumped.onTimelineChanged(shown).state.followTarget)
  }

  @Test
  fun savedPlaceUsesCanonicalEntryIdAmongIdenticalReplies() {
    val before =
      timeline(
        user("user-1"),
        assistant("older", text = "Done").copy(entryId = "entry-old"),
        user("user-2"),
        assistant("newer", text = "Done").copy(entryId = "entry-new"),
      )
    val restored = before.restoreAt("older")
    val loaded =
      timeline(
        user("user-1"),
        assistant("loaded-old", text = "Done").copy(entryId = "entry-old"),
        user("user-2"),
        assistant("loaded-new", text = "Done").copy(entryId = "entry-new"),
      )
    val cached =
      timeline(user("user-1"), assistant("cached-old", text = "Done"), user("user-2"), assistant("cached-new", text = "Done"))

    assertEquals("message:loaded-old", chatTimelineItemKey(loaded.items[loaded.readingIndex(restored)]))
    assertEquals(-1, cached.readingIndex(restored))
  }

  @Test
  fun savedPlaceRejectsIdenticalReplyWithDifferentEntryIdWhenOriginalLeftWindow() {
    val before =
      timeline(
        user("user-1"),
        assistant("older", text = "Done").copy(entryId = "entry-old"),
        user("user-2"),
        assistant("newer", text = "Done").copy(entryId = "entry-new"),
      )
    val restored = before.restoreAt("older")
    val windowWithoutOriginal = timeline(user("user-2"), assistant("loaded-new", text = "Done").copy(entryId = "entry-new"))
    val cachedWithoutOriginal = timeline(user("user-2"), assistant("cached-new", text = "Done"))

    assertEquals(-1, windowWithoutOriginal.readingIndex(restored))
    assertEquals(0, cachedWithoutOriginal.readingIndex(restored))
  }

  @Test
  fun readingRestoreWaitsForLiveHistoryAfterCachedMiss() {
    assertEquals(false, shouldAbandonReadingRestore(historyLoading = true, historyFromCache = false))
    assertEquals(false, shouldAbandonReadingRestore(historyLoading = false, historyFromCache = true))
    assertEquals(true, shouldAbandonReadingRestore(historyLoading = false, historyFromCache = false))
  }

  @Test
  fun savedPlaceDoesNotMatchCacheProjectionWithDroppedInlineMedia() {
    val liveContent =
      listOf(
        ChatMessageContent(type = "text", text = "answer"),
        ChatMessageContent(type = "image", mimeType = "image/png", base64 = "aGVsbG8="),
      )
    val before = timeline(assistant("before", text = "answer").copy(entryId = "entry", content = liveContent))
    val restored = before.restoreAt("before")
    val cached = timeline(assistant("cached", text = "answer"))
    val loaded = timeline(assistant("loaded", text = "answer").copy(entryId = "entry", content = liveContent))

    assertEquals(-1, cached.readingIndex(restored))
    assertEquals("message:loaded", chatTimelineItemKey(loaded.items[loaded.readingIndex(restored)]))

    val recreated = cached.recreateReader(restored)
    assertEquals(40, recreated.readingOffset)
    assertEquals(0, loaded.readingIndex(recreated))

    val timedLive = timeline(assistant("timed", text = "answer").copy(timestampMs = 5L, entryId = "entry", content = liveContent))
    val timedCache = timeline(assistant("cached", text = "answer").copy(timestampMs = 5L))
    val savedLive = timedLive.restoreAt("timed")
    assertEquals(0, timedCache.readingIndex(savedLive))
    assertEquals(-1, cached.readingIndex(savedLive))
    assertEquals(0, loaded.readingIndex(savedLive))

    val savedOffline = cached.restoreAt("cached")
    assertEquals(0, loaded.readingIndex(savedOffline, olderComplete = true))
    val ambiguous =
      timeline(
        user("prompt-1"),
        assistant("plain", text = "answer").copy(entryId = "plain"),
        user("prompt-2"),
        assistant("image", text = "answer").copy(entryId = "entry", content = liveContent),
      )
    assertEquals(-1, ambiguous.readingIndex(savedOffline, olderComplete = true))
  }

  @Test
  fun restoredReaderRebindsRegeneratedMessageIds() {
    val before =
      timeline(
        user("user-before", text = "original prompt", timestampMs = 1000L, idempotencyKey = "run-1:user"),
        assistant("assistant-before", text = "same reply"),
      )
    val savedState =
      ChatReaderState(
        initialized = true,
        followTarget = ChatScrollFollowTarget.LatestContent,
        latestUserMessageId = before.latestUserMessageId,
        latestUserMessageVersion = before.latestUserMessageVersion,
        latestContentVersion = before.latestContentVersion,
      )
    val saver = createChatReaderStateSaver()
    val saved = with(saver) { SaverScope { true }.save(savedState) }
    val restored = requireNotNull(saver.restore(requireNotNull(saved)))
    val after =
      timeline(
        user("user-after", text = "rewritten prompt", timestampMs = 2000L, idempotencyKey = "run-1:user"),
        assistant("assistant-after", text = "same reply"),
      )

    val transition = restored.onTimelineChanged(after)

    assertEquals(ChatScrollFollowTarget.LatestContent, transition.state.followTarget)
    assertEquals(after.latestContentIndex, transition.scrollIndex)
    assertEquals("user-after", transition.state.latestUserMessageId)
    assertEquals(after.latestUserMessageVersion, transition.state.latestUserMessageVersion)
  }

  @Test
  fun restoredReaderRecognizesRegeneratedPromptBeforeNewerUserTurn() {
    val before =
      timeline(
        user("user-before", text = "original prompt", timestampMs = 1000L, idempotencyKey = "run-1:user"),
        assistant("assistant-before", text = "original reply"),
      )
    val restored =
      ChatReaderState(
        initialized = true,
        followTarget = ChatScrollFollowTarget.LatestContent,
        latestUserMessageId = before.latestUserMessageId,
        latestUserMessageVersion = before.latestUserMessageVersion,
        latestContentVersion = before.latestContentVersion,
      )
    val after =
      timeline(
        user("user-restored", text = "original prompt", timestampMs = 2000L, idempotencyKey = "run-1:user"),
        assistant("assistant-restored", text = "original reply"),
        user("user-new", text = "new prompt", timestampMs = 3000L, idempotencyKey = "run-2:user"),
      )

    val transition = restored.onTimelineChanged(after)

    assertEquals(ChatScrollFollowTarget.LatestContent, transition.state.followTarget)
    assertEquals(after.latestContentIndex, transition.scrollIndex)
    assertTrue(transition.animated)
    assertEquals("user-new", transition.state.latestUserMessageId)
    assertEquals(after.latestUserMessageVersion, transition.state.latestUserMessageVersion)
  }

  @Test
  fun restoredReaderTreatsCurrentTimelineAsBaseline() {
    val timeline = timeline(user("user-1"), assistant("assistant-1"))
    val restored =
      ChatReaderState(
        initialized = true,
        hasNewerContent = false,
        latestUserMessageId = "user-1",
        latestContentVersion = timeline.latestContentVersion,
      )

    val transition = restored.onTimelineChanged(timeline)

    assertEquals(restored, transition.state)
    assertNull(transition.scrollIndex)
  }

  @Test
  fun questionTerminalStateAndHydratedAnswersChangeContentVersion() {
    val pending =
      ChatQuestionPrompt(
        QuestionRecord(
          id = "ask-1",
          questions = emptyList(),
          createdAtMs = 1_000,
          expiresAtMs = Long.MAX_VALUE,
          status = "pending",
        ),
      )
    val pendingTimeline = questionTimeline(pending)
    val unavailableTimeline = questionTimeline(pending.copy(recoveryUnavailable = true))
    val answered = pending.copy(record = pending.record.copy(status = "answered"))
    val answeredWithoutValues = questionTimeline(answered)
    val answeredWithValues =
      questionTimeline(
        answered.copy(
          record =
            answered.record.copy(
              answers =
                QuestionAnswers(
                  mapOf("choice" to listOf("Yes")),
                ),
            ),
        ),
      )

    assertNotEquals(pendingTimeline.latestContentVersion, unavailableTimeline.latestContentVersion)
    assertNotEquals(answeredWithoutValues.latestContentVersion, answeredWithValues.latestContentVersion)
  }

  @Test
  fun staleRowDisposalCannotCancelCurrentReaderAction() = assertRetiredRowCannotCancelCurrentReaderAction { _, row -> row.cancel() }

  @Test
  fun retiredRowLaunchCannotCancelCurrentReaderAction() =
    assertRetiredRowCannotCancelCurrentReaderAction { scope, row ->
      scope.cancel()
      row.launch { error("Retired row ran") }
    }

  @Test
  fun retiredRowPauseCannotCancelCurrentReaderAction() =
    assertRetiredRowCannotCancelCurrentReaderAction { scope, row ->
      scope.cancel()
      row.pause()
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun rowCancellationBeforeDispatchReleasesNavigation() =
    runTest {
      val navigation = ChatReaderNavigation(backgroundScope)
      val rowScope = CoroutineScope(coroutineContext + SupervisorJob())
      val placement = CompletableDeferred<Unit>()
      var revealed = false
      try {
        ChatReaderAction(rowScope, navigation).launch {
          placement.await()
          revealed = true
        }
        rowScope.cancel()
        placement.complete(Unit)
        runCurrent()
        assertFalse("Disposed row must not reveal", revealed)
        assertFalse("A never-started job must not retain navigation ownership", navigation.isNavigating)
      } finally {
        rowScope.cancel()
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun cancelledReaderRejectsStillLiveRowWithoutThrowingFromCallback() =
    runTest {
      val readerScope = CoroutineScope(coroutineContext + SupervisorJob())
      val rowScope = CoroutineScope(coroutineContext + SupervisorJob())
      val events = mutableListOf<String>()
      val navigation = ChatReaderNavigation(readerScope, pauseFollowing = { events += "pause" })
      try {
        readerScope.cancel()
        val request = navigation.launch(rowScope) { events += "reveal" }
        runCurrent()
        assertTrue("Retired reader returns a cancelled request", request.isCancelled)
        assertTrue("Retired reader cannot pause or reveal", events.isEmpty())
        assertFalse(navigation.isNavigating)
      } finally {
        readerScope.cancel()
        rowScope.cancel()
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  private fun assertRetiredRowCannotCancelCurrentReaderAction(onRetiredAction: (CoroutineScope, ChatReaderAction) -> Unit) =
    runTest {
      val navigation = ChatReaderNavigation(backgroundScope)
      val firstScope = CoroutineScope(coroutineContext + SupervisorJob())
      val secondScope = CoroutineScope(coroutineContext + SupervisorJob())
      val first = ChatReaderAction(firstScope, navigation)
      val second = ChatReaderAction(secondScope, navigation)
      val gate = CompletableDeferred<Unit>()
      val events = mutableListOf<String>()
      try {
        first.launch {
          try {
            gate.await()
            events += "old reveal"
          } finally {
            events += "old retired"
          }
        }
        runCurrent()
        second.launch {
          gate.await()
          events += "current reveal"
        }
        runCurrent()
        onRetiredAction(firstScope, first)
        gate.complete(Unit)
        runCurrent()
        assertEquals(listOf("old retired", "current reveal"), events)
        assertFalse(navigation.isNavigating)
      } finally {
        firstScope.cancel()
        secondScope.cancel()
      }
    }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun closeAndReaderRetirementFencePendingNavigationWithoutPoisoningReuse() =
    runTest {
      val navigation = ChatReaderNavigation(backgroundScope)
      val rowScope = CoroutineScope(coroutineContext + SupervisorJob())
      val action = ChatReaderAction(rowScope, navigation)
      val events = mutableListOf<String>()
      try {
        val closed = CompletableDeferred<Unit>()
        action.launch {
          closed.await()
          events += "closed reveal"
        }
        runCurrent()
        action.cancel()
        closed.complete(Unit)
        runCurrent()
        assertTrue(events.isEmpty())
        action.launch { events += "fresh reveal" }
        runCurrent()
        assertEquals(listOf("fresh reveal"), events)
        val disposed = CompletableDeferred<Unit>()
        action.launch {
          disposed.await()
          events += "disposed reveal"
        }
        runCurrent()
        navigation.retire()
        disposed.complete(Unit)
        runCurrent()
        assertEquals(listOf("fresh reveal"), events)
        assertFalse(navigation.isNavigating)
      } finally {
        rowScope.cancel()
      }
    }

  private fun timeline(vararg messages: ChatMessage): ChatTimeline =
    prepareChatHistory(messages.toList(), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
      pendingRunCount = 0,
      pendingToolCalls = emptyList(),
      streamingAssistantText = null,
    )

  private fun emptyTimeline(): ChatTimeline = timeline()

  private fun questionTimeline(question: ChatQuestionPrompt): ChatTimeline =
    prepareChatHistory(emptyList(), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
      pendingRunCount = 0,
      pendingToolCalls = emptyList(),
      streamingAssistantText = null,
      questions = listOf(question),
    )

  private fun activeTimeline(
    message: ChatMessage,
    stream: String?,
  ): ChatTimeline =
    prepareChatHistory(listOf(message), "agent:main:main", mainSessionKey = "agent:main:main").buildTimeline(
      pendingRunCount = 1,
      pendingToolCalls = emptyList(),
      streamingAssistantText = stream,
    )

  private fun user(
    id: String,
    text: String = id,
    timestampMs: Long? = null,
    idempotencyKey: String? = null,
  ) = message(id, "user", text, timestampMs, idempotencyKey)

  private fun assistant(
    id: String,
    text: String = id,
  ) = message(id, "assistant", text, timestampMs = null, idempotencyKey = null)

  private fun message(
    id: String,
    role: String,
    text: String,
    timestampMs: Long?,
    idempotencyKey: String?,
  ) = ChatMessage(
    id = id,
    role = role,
    content = listOf(ChatMessageContent(type = "text", text = text)),
    timestampMs = timestampMs,
    idempotencyKey = idempotencyKey,
  )
}
