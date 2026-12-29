package ai.openclaw.app.ui.chat

import androidx.compose.foundation.gestures.stopScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch

private const val MAX_UNPOSITIONED_RESTORE_PAGES = 4

internal enum class ChatScrollFollowTarget {
  ReadAnchor,
  LatestContent,
}

internal data class ChatReaderState(
  val ownerSessionKey: String? = null,
  val initialized: Boolean = false,
  val followTarget: ChatScrollFollowTarget? = null,
  val hasNewerContent: Boolean = false,
  val latestUserMessageId: String? = null,
  val latestUserMessageVersion: String? = null,
  val latestContentVersion: String? = null,
  val readingItemKey: String? = null,
  val readingOffset: Int = 0,
  val readingItemVersion: String? = null,
  val readingItemCanonicalVersion: String? = null,
  val readingWindowSize: Int = 0,
  val readingToolLimit: Int = 0,
  val readingToolBoundary: String? = null,
  val readingTailHeight: Int? = null,
  val readingTextRun: Int = -1,
  val previousPosition: PreviousChatPosition? = null,
) {
  val waitingForResults: Boolean get() = (previousPosition?.openResults ?: 0) > 0
}

private class ChatReaderSession(
  initial: ChatReaderState,
  pending: ChatReaderState? = initial,
) {
  var pendingResults by mutableStateOf(pending?.takeIf { initial.initialized && it.ownerSessionKey == initial.ownerSessionKey && it.waitingForResults })
  val current = mutableStateOf(if (initial.waitingForResults) initial.copy(previousPosition = null) else initial)
}

internal fun chatReaderOwnerKey(parts: List<String>): String = parts.joinToString("") { "${it.length}:$it" }

internal fun createChatReaderStateSaver(
  expectedSessionKey: String? = null,
  legacySessionKey: String? = expectedSessionKey,
  timeline: () -> ChatTimeline? = { null },
) = listSaver<ChatReaderState, Any>(
  save = { state ->
    val history = state.readingItemKey?.let { timeline() }
    val item =
      if (state.previousPosition == null && state.readingItemVersion == null && state.readingItemCanonicalVersion == null) {
        history?.items?.firstOrNull { chatTimelineItemKey(it) == state.readingItemKey }
      } else {
        null
      }
    listOfNotNull(
      state.ownerSessionKey != null,
      state.ownerSessionKey.orEmpty(),
      state.initialized,
      state.followTarget?.name.orEmpty(),
      state.hasNewerContent,
      state.latestUserMessageId != null,
      state.latestUserMessageId.orEmpty(),
      state.latestUserMessageVersion != null,
      state.latestUserMessageVersion.orEmpty(),
      state.latestContentVersion != null,
      state.latestContentVersion.orEmpty(),
      state.readingItemKey.orEmpty(),
      state.readingOffset,
      (state.readingItemVersion ?: item?.let(::chatTimelineItemVersion)).orEmpty(),
      (state.readingItemCanonicalVersion ?: item?.let(::chatTimelineItemCanonicalVersion)).orEmpty(),
      state.readingWindowSize.takeIf { it > 0 } ?: history?.historyMessageCount ?: 0,
      state.readingToolLimit,
      state.readingToolBoundary.orEmpty(),
      state.readingTailHeight ?: -1,
      state.readingTextRun,
      state.previousPosition?.openResults,
      state.previousPosition?.listIndex,
      state.previousPosition
        ?.observedCalls
        ?.takeIf { it.isNotEmpty() }
        ?.let { ArrayList(it) },
    )
  },
  restore = { saved ->
    val restored =
      ChatReaderState(
        ownerSessionKey = (saved[1] as String).takeIf { saved[0] as Boolean },
        initialized = saved[2] as Boolean,
        followTarget =
          (saved[3] as String).takeIf(String::isNotEmpty)?.let(ChatScrollFollowTarget::valueOf),
        hasNewerContent = saved[4] as Boolean,
        latestUserMessageId = (saved[6] as String).takeIf { saved[5] as Boolean },
        latestUserMessageVersion = (saved[8] as String).takeIf { saved[7] as Boolean },
        latestContentVersion = (saved[10] as String).takeIf { saved[9] as Boolean },
        readingItemKey = (saved.getOrNull(11) as? String)?.takeIf(String::isNotEmpty),
        readingOffset = saved.getOrNull(12) as? Int ?: 0,
        readingItemVersion = (saved.getOrNull(13) as? String)?.takeIf(String::isNotEmpty),
        readingItemCanonicalVersion = (saved.getOrNull(14) as? String)?.takeIf(String::isNotEmpty),
        readingWindowSize = (saved.getOrNull(15) as? Int)?.coerceAtLeast(0) ?: 0,
        readingToolLimit = (saved.getOrNull(16) as? Int)?.coerceAtLeast(0) ?: 0,
        readingToolBoundary = (saved.getOrNull(17) as? String)?.takeIf(String::isNotEmpty),
        readingTailHeight = (saved.getOrNull(18) as? Int)?.takeIf { it >= 0 },
        readingTextRun = saved.getOrNull(19) as? Int ?: -1,
        previousPosition =
          (saved.getOrNull(20) as? Int)?.let { count ->
            PreviousChatPosition(
              openResults = count.coerceAtLeast(0),
              listIndex = saved.getOrNull(21) as? Int ?: -1,
              observedCalls = (saved.getOrNull(22) as? List<*>)?.filterIsInstance<String>()?.toSet().orEmpty(),
            )
          },
      )
    val owner = if (saved.size == 13) legacySessionKey else expectedSessionKey
    when {
      expectedSessionKey == null -> restored
      restored.ownerSessionKey == owner -> restored.copy(ownerSessionKey = expectedSessionKey)
      else -> ChatReaderState(ownerSessionKey = expectedSessionKey)
    }
  },
)

internal data class ChatReaderTransition(
  val state: ChatReaderState,
  val scrollIndex: Int? = null,
  val animated: Boolean = false,
)

internal data class ChatReaderScrollController(
  val listState: LazyListState,
  val showJumpToLatest: Boolean,
  val jumpToLatest: () -> Unit,
  val retryReadingRestore: (() -> Unit)?,
  val expandedTools: ChatToolDisclosures,
  val navigation: ChatReaderNavigation,
  val nestedScrollConnection: NestedScrollConnection,
)

private data class ChatReaderViewport(
  val scrolling: Boolean,
  val index: Int,
  val offset: Int,
  val placementRevision: Int,
  val layout: LazyListLayoutInfo,
  val canScroll: Boolean,
  val navigating: Boolean,
)

internal class ChatReaderNavigation(
  private val scope: CoroutineScope,
  private val listState: LazyListState? = null,
  private val pauseFollowing: () -> Unit = {},
) {
  val anchors = ChatReaderAnchors(listState)

  private data class Request(
    val job: Job,
    val automatic: Boolean,
  )

  private var active by mutableStateOf<Request?>(null)
  val isNavigating: Boolean get() = active != null

  fun launch(
    owner: CoroutineScope,
    automatic: Boolean = false,
    action: suspend () -> Unit,
  ): Job =
    owner.launch(start = CoroutineStart.UNDISPATCHED) {
      // Admit in the coroutine before suspension: cancelled row/session callbacks
      // return a cancelled job without retiring current work or skipping its cleanup.
      ensureActive()
      scope.ensureActive()
      if (!automatic) {
        anchors.invalidate()
        pauseFollowing()
      }
      retire()
      val request = coroutineContext.job
      active = Request(request, automatic)
      try {
        listState?.stopScroll()
        action()
      } finally {
        if (active?.job === request) active = null
      }
    }

  fun pause() {
    launch(scope) {}
  }

  fun cancel(request: Job) {
    if (active?.job === request) pause() else request.cancel()
  }

  fun cancelAutomatic() {
    active?.takeIf { it.automatic }?.job?.cancel()
  }

  fun retire() {
    active?.job?.cancel()
    active = null
  }

  fun viewportHeight(contentHeight: Int): Int = minOf(contentHeight, listState?.layoutInfo?.viewportSize?.height ?: contentHeight)
}

internal class ChatReaderAction(
  private val scope: CoroutineScope,
  private val navigation: ChatReaderNavigation,
) {
  private var request: Job? = null

  fun launch(action: suspend () -> Unit) {
    request = navigation.launch(scope, action = action)
  }

  fun pause() = launch {}

  fun cancel() {
    request?.let(navigation::cancel)
    request = null
  }

  fun viewportHeight(contentHeight: Int): Int = navigation.viewportHeight(contentHeight)
}

internal val LocalChatReaderNavigation = staticCompositionLocalOf<ChatReaderNavigation?> { null }

@Composable
internal fun rememberChatReaderAction(): ChatReaderAction {
  val scope = rememberCoroutineScope()
  val navigation = LocalChatReaderNavigation.current ?: remember(scope) { ChatReaderNavigation(scope) }
  val action = remember(scope, navigation) { ChatReaderAction(scope, navigation) }
  DisposableEffect(action) { onDispose { action.cancel() } }
  return action
}

@Composable
internal fun rememberChatReaderScrollController(
  sessionKey: String,
  timeline: ChatTimeline,
  historyLoading: Boolean,
  historyFromCache: Boolean = false,
  ownerKey: String = sessionKey,
  previousReader: PreviousChatReader? = null,
  olderPagesLoaded: Int = 0,
  olderComplete: Boolean = false,
  windowRevision: Long = 0,
  onRestoreOlderHistory: (() -> Unit)? = null,
  olderRestoreFailed: Boolean = false,
  onRevealReadingItem: (ChatReaderState) -> Boolean = { false },
  localSendAdmission: String? = null,
  itemIndexOffset: Int = 0,
): ChatReaderScrollController {
  val listState = key(sessionKey) { rememberLazyListState() }
  val scope = key(sessionKey) { rememberCoroutineScope() }
  val targetTolerancePx = with(LocalDensity.current) { 24.dp.roundToPx() }
  val currentTimeline by rememberUpdatedState(timeline)
  val fromCache by rememberUpdatedState(historyFromCache)
  val currentItemIndexOffset by rememberUpdatedState(itemIndexOffset)
  val sessionSaver =
    remember(ownerKey) {
      val saver = createChatReaderStateSaver(ownerKey, legacySessionKey = sessionKey) { currentTimeline }
      Saver<ChatReaderSession, Any>(
        save = { session ->
          with(saver) {
            val viewport = session.current.value
            val pending = session.pendingResults
            when {
              pending == null -> save(viewport)
              viewport.readingItemKey == pending.readingItemKey && viewport.readingOffset == pending.readingOffset -> save(pending)
              else -> arrayListOf(save(viewport), save(pending))
            }
          }
        },
        restore = { saved ->
          if (saved is List<*> && saved.size == 2) {
            val viewport = (saved[0] as? List<*>)?.let(saver::restore)
            val pending = (saved[1] as? List<*>)?.let(saver::restore)
            viewport?.let { ChatReaderSession(it, pending) }
          } else {
            saver.restore(saved)?.let { ChatReaderSession(it) }
          }
        },
      )
    }
  val session by
    rememberSaveable(ownerKey, stateSaver = sessionSaver) {
      val initial = previousReader?.state?.takeIf { it.ownerSessionKey == ownerKey } ?: ChatReaderState(ownerSessionKey = ownerKey)
      mutableStateOf(ChatReaderSession(initial))
    }
  var readerState by session.current
  var isUserScrolling by remember(sessionKey) { mutableStateOf(false) }
  var restoring by remember(sessionKey) { mutableStateOf(readerState.readingItemKey != null && readerState.followTarget == null) }
  var restoringLiveEdge by remember(ownerKey) { mutableStateOf(readerState.followTarget == ChatScrollFollowTarget.LatestContent) }
  var lastRestoreMessageCount by remember(ownerKey) { mutableStateOf(-1) }
  var lastRestorePage by remember(ownerKey) { mutableStateOf(olderPagesLoaded) }
  var lastRestoreWindow by remember(ownerKey) { mutableStateOf(windowRevision) }
  var unpositionedProbes by remember(ownerKey) { mutableStateOf(0) }
  val expandedTools = rememberExpandedTools(ownerKey) { currentTimeline }
  var manualCachePosition by remember(ownerKey) { mutableStateOf<ChatReaderState?>(null) }

  val navigation =
    remember(scope) {
      ChatReaderNavigation(scope, listState) {
        // Explicit reading replaces the gesture; its idle must not restore following.
        // The viewport still hides Jump while the latest content remains visible.
        isUserScrolling = false
        restoring = false
        restoringLiveEdge = false
        manualCachePosition = null
        session.pendingResults = null
        readerState = readerState.copy(followTarget = null, hasNewerContent = true, previousPosition = null)
      }
    }

  DisposableEffect(navigation) {
    onDispose {
      navigation.retire()
      navigation.anchors.clearReading()
    }
  }
  LaunchedEffect(navigation) {
    listState.interactionSource.interactions.collect { interaction ->
      if (interaction is DragInteraction.Start) navigation.pause()
    }
  }

  val nestedScroll =
    remember(ownerKey) {
      object : NestedScrollConnection {
        override fun onPreScroll(
          available: Offset,
          source: NestedScrollSource,
        ): Offset {
          // A code viewport can consume the whole drag without scrolling the transcript.
          // Its reader intent must still retire follow, without consuming the gesture.
          if (source == NestedScrollSource.UserInput && available.y != 0f) {
            navigation.anchors.invalidate()
            manualCachePosition = null
            session.pendingResults = null
            restoring = false
            restoringLiveEdge = false
            readerState = readerState.copy(followTarget = null, previousPosition = null)
            // Bring-into-view also emits UserInput; do not cancel its own reveal.
            navigation.cancelAutomatic()
          }
          return Offset.Zero
        }
      }
    }

  suspend fun applyTransition(transition: ChatReaderTransition) =
    coroutineScope {
      readerState = transition.state
      if (transition.state.followTarget != null) {
        session.pendingResults = null
        manualCachePosition = null
        restoring = false
        navigation.anchors.clearReading()
      }
      val index = transition.scrollIndex ?: return@coroutineScope
      navigation
        .launch(this, automatic = true) {
          if (transition.animated) {
            listState.animateScrollToItem(index + currentItemIndexOffset)
          } else {
            listState.scrollToItem(index + currentItemIndexOffset)
          }
        }.join()
    }

  // Explicit local admission resumes following; remote user turns never do.
  LaunchedEffect(ownerKey, localSendAdmission) {
    if (localSendAdmission != null) applyTransition(readerState.jumpToLatest(currentTimeline))
  }

  // LazyList's saver stores an index, which can point at another row after live
  // updates during recreation. Restore a stable row key before resuming observation.
  val canLoadOlder = onRestoreOlderHistory != null
  val readingIndex = if (restoring) remember(timeline, readerState, olderComplete) { timeline.readingIndex(readerState, olderComplete) } else -1
  val pendingTarget = session.pendingResults
  val toolIndex = if (pendingTarget == null) readingIndex else remember(timeline, pendingTarget, olderComplete) { timeline.readingIndex(pendingTarget, olderComplete) }
  val reopenTools =
    (timeline.items.getOrNull(toolIndex) as? ChatTimelineItem.ToolActivity)?.let { group ->
      if (expandedTools[group] != null) return@let null
      val target = pendingTarget ?: readerState
      val limit = group.restoredToolLimit(target.readingToolLimit, target.readingToolBoundary)
      if (limit > 0) group to limit else null
    }
  LaunchedEffect(ownerKey, timeline, restoring, historyLoading, historyFromCache, olderPagesLoaded, windowRevision, canLoadOlder, olderComplete, olderRestoreFailed, reopenTools, session.pendingResults) {
    fun requestOlderFor(target: ChatReaderState): Boolean {
      if (onRestoreOlderHistory == null) return false
      val savedWindow = target.readingWindowSize
      val newerMessages = target.latestUserMessageVersion?.let(timeline::messagesAfterUserVersion)
      val advanced = lastRestoreMessageCount < timeline.historyMessageCount
      val cursorAdvanced = olderPagesLoaded > lastRestorePage
      val reopened = lastRestoreMessageCount >= 0 && windowRevision != lastRestoreWindow
      val withinWindow = !reopened && advanced && lastRestoreMessageCount - (newerMessages ?: 0) < savedWindow
      val unpositioned = savedWindow == 0 || newerMessages == null || !advanced
      val canProbe = (reopened || (cursorAdvanced && unpositioned)) && unpositionedProbes < MAX_UNPOSITIONED_RESTORE_PAGES
      if (!withinWindow && !canProbe) return false
      lastRestoreMessageCount = timeline.historyMessageCount
      lastRestorePage = olderPagesLoaded
      lastRestoreWindow = windowRevision
      if (!withinWindow) unpositionedProbes++
      onRestoreOlderHistory()
      return true
    }

    expandedTools.reconcile()
    if (historyFromCache) {
      lastRestoreMessageCount = -1
      lastRestorePage = olderPagesLoaded
      lastRestoreWindow = windowRevision
      unpositionedProbes = 0
    }
    val pending = session.pendingResults
    if (reopenTools != null && (restoring || pending != null)) {
      val (group, limit) = reopenTools
      expandedTools[group] = limit
      return@LaunchedEffect
    }
    if (pending != null) {
      val group = timeline.items.getOrNull(toolIndex) as? ChatTimelineItem.ToolActivity
      val disclosure = group?.let { expandedTools[it] }
      val settled = !historyFromCache && !historyLoading
      if (group != null && disclosure != null) {
        val restored = pending.restoreResults(group, disclosure, timeline, historySettled = settled)
        if (restored != pending) {
          session.pendingResults = restored.takeIf { it.waitingForResults }
          if (disclosure.openResults.isNotEmpty()) {
            restoring = true
            readerState = restored
          }
          return@LaunchedEffect
        }
      } else if (!restoring && settled && !olderRestoreFailed) {
        if (toolIndex < 0 && (onRevealReadingItem(pending) || requestOlderFor(pending))) return@LaunchedEffect
        session.pendingResults = null
      }
    }
    if (!restoring) {
      val manual = manualCachePosition ?: return@LaunchedEffect
      if (historyFromCache || (timeline.items.isEmpty() && onRestoreOlderHistory == null)) return@LaunchedEffect
      manualCachePosition = null
      if (!listState.isScrollInProgress && !navigation.isNavigating && readerState.followTarget == null) {
        readerState = manual
        restoring = true
      }
      return@LaunchedEffect
    }
    if (timeline.items.isEmpty() && onRestoreOlderHistory == null) return@LaunchedEffect
    if (readingIndex < 0 && onRevealReadingItem(readerState)) return@LaunchedEffect
    val provisional = if (readingIndex < 0 && currentItemIndexOffset == 0) readerState.provisionalMessageIndex(timeline) else null
    if (provisional != null) {
      navigation.launch(this, automatic = true) { listState.scrollToItem(provisional, readerState.readingOffset) }.join()
      if (!restoring || olderRestoreFailed) return@LaunchedEffect
    }
    if (readingIndex >= 0) {
      val target = readingIndex + currentItemIndexOffset
      val row = timeline.items[readingIndex]
      var offset = readerState.readingOffset
      navigation
        .launch(this, automatic = true) {
          val savedTail = readerState.readingTailHeight
          if (row is ChatTimelineItem.Message && (row.hasImages() || (historyFromCache && savedTail != null))) {
            listState.scrollToItem(target)
            val key = chatTimelineItemKey(row)
            if (navigation.anchors.decodingImages(key)) {
              snapshotFlow { navigation.anchors.decodingImages(key) }.first { !it }
            }
            val tail = navigation.anchors.textTail(key, readerState.readingTextRun)
            if (savedTail != null && tail != null) offset += tail - savedTail
          }
          val boundary = readerState.readingToolBoundary
          if (row is ChatTimelineItem.ToolActivity && boundary != null) {
            listState.scrollToItem(target)
            offset += expandedTools[row]?.offsetChange(row, boundary, savedTail) ?: 0
          }
          listState.scrollToItem(target, offset)
        }.join()
      if (historyFromCache || !restoring) return@LaunchedEffect
      val first = listState.firstVisibleItemIndex
      val clamped = !listState.canScrollForward && (first < target || (first == target && listState.firstVisibleItemScrollOffset < offset))
      if (!clamped || onRestoreOlderHistory == null) {
        restoring = false
        return@LaunchedEffect
      }
    }
    if (olderRestoreFailed && !historyFromCache && onRestoreOlderHistory != null) {
      navigation.launch(this, automatic = true) { listState.scrollToItem(timeline.items.size + currentItemIndexOffset) }.join()
    } else if (shouldAbandonReadingRestore(historyLoading, historyFromCache)) {
      if (requestOlderFor(readerState) || provisional != null) return@LaunchedEffect
      if (readingIndex < 0) applyTransition(readerState.onMissingReadingItem(timeline))
      restoring = false
    }
  }

  // Loading only changes empty-timeline transitions. A populated-history refresh
  // must not cancel a moving scroll after its content version has been recorded.
  LaunchedEffect(ownerKey, timeline, historyLoading && timeline.items.isEmpty(), restoring, historyFromCache && restoringLiveEdge) {
    if (restoring) return@LaunchedEffect
    if (restoringLiveEdge) {
      if (timeline.items.isEmpty()) return@LaunchedEffect
      applyTransition(initialChatReaderTransition(timeline, ownerSessionKey = ownerKey))
      if (!historyFromCache) restoringLiveEdge = false
      return@LaunchedEffect
    }
    val transition =
      if (readerState.initialized) {
        readerState.onTimelineChanged(timeline, historyLoading)
      } else {
        initialChatReaderTransition(timeline, ownerSessionKey = ownerKey)
      }
    applyTransition(transition)
  }

  LaunchedEffect(ownerKey) {
    fun rememberPosition(
      index: Int,
      offset: Int,
    ) {
      val item = currentTimeline.items.getOrNull(index - currentItemIndexOffset) ?: return
      val disclosure = (item as? ChatTimelineItem.ToolActivity)?.let { expandedTools[it] }
      val mediaKey = if (item is ChatTimelineItem.Message && (fromCache || item.hasImages())) chatTimelineItemKey(item) else null
      val run = mediaKey?.let { navigation.anchors.textRun(it, offset) } ?: -1
      val tail = mediaKey?.let { navigation.anchors.textTail(it, run) }
      val position = readerState.withReadingPosition(item, offset, disclosure, tail, run)
      if (!fromCache || listState.isScrollInProgress) {
        readerState = position
        return
      }
      val cached =
        position.copy(
          readingItemVersion = chatTimelineItemVersion(item),
          readingItemCanonicalVersion = chatTimelineItemCanonicalVersion(item),
          readingWindowSize = currentTimeline.historyMessageCount,
        )
      readerState = cached
      manualCachePosition = cached
    }

    var previousViewport: ChatReaderViewport? = null
    snapshotFlow {
      ChatReaderViewport(
        listState.isScrollInProgress,
        listState.firstVisibleItemIndex,
        listState.firstVisibleItemScrollOffset,
        navigation.anchors.revision,
        listState.layoutInfo,
        listState.canScrollBackward || listState.canScrollForward,
        navigation.isNavigating || restoring,
      )
    }.collect { viewport ->
      // Observe geometry during navigation without replaying its suppressed resize later.
      val previous = previousViewport
      previousViewport = viewport
      if (!readerState.initialized || viewport.navigating || restoring) return@collect
      val (scrolling, index, offset) = viewport
      val resizedToFit =
        previous != null && !previous.navigating && !previous.scrolling && previous.canScroll &&
          !viewport.canScroll && viewport.layout.totalItemsCount > 0 &&
          previous.layout.viewportSize != viewport.layout.viewportSize
      if (scrolling) {
        rememberPosition(index, offset)
        navigation.anchors.clearReading()
        isUserScrolling = true
        readerState = readerState.copy(followTarget = null)
        return@collect
      } else if (isUserScrolling || resizedToFit) {
        isUserScrolling = false
        readerState = readerState.onViewportChanged(index - currentItemIndexOffset, offset, currentTimeline, targetTolerancePx)
      }
      if (readerState.followTarget == null) rememberPosition(index, offset)
      if (readerState.followTarget != null) {
        session.pendingResults = null
        navigation.anchors.clearReading()
      } else if (navigation.anchors.needsCorrection()) {
        navigation
          .launch(this, automatic = true) {
            listState.scroll {
              if (readerState.followTarget == null) navigation.anchors.correct(::scrollBy)
            }
          }.join()
      }
    }
  }

  // reverseLayout puts the latest tail at the viewport start. Scrolling within
  // content padding does not hide text; this geometry must not change follow intent.
  val latestContentHidden by
    remember(listState) {
      derivedStateOf {
        val layoutInfo = listState.layoutInfo
        val latestItem = layoutInfo.visibleItemsInfo.firstOrNull { it.index == currentTimeline.latestContentIndex?.plus(currentItemIndexOffset) }
        latestItem?.let { it.offset < layoutInfo.viewportStartOffset } ?: listState.canScrollBackward
      }
    }
  return ChatReaderScrollController(
    listState = listState,
    showJumpToLatest = (readerState.hasNewerContent || restoring) && timeline.items.isNotEmpty() && latestContentHidden,
    jumpToLatest = {
      navigation.retire()
      restoringLiveEdge = historyFromCache
      scope.launch(start = CoroutineStart.UNDISPATCHED) {
        applyTransition(readerState.jumpToLatest(currentTimeline))
      }
    },
    retryReadingRestore = onRestoreOlderHistory.takeIf { restoring || (pendingTarget != null && toolIndex < 0) },
    expandedTools = expandedTools,
    navigation = navigation,
    nestedScrollConnection = nestedScroll,
  )
}

internal fun ChatTimeline.readingIndex(
  state: ChatReaderState,
  olderComplete: Boolean = false,
): Int = items.readingIndex(state, olderComplete, historyRows)

internal fun PreparedChatHistory.foldedReadingItem(
  state: ChatReaderState,
  olderComplete: Boolean = false,
): String? {
  if (workSpans.isEmpty()) return null
  val index = rows.readingIndex(state, olderComplete, rows)
  val span = workSpans.firstOrNull { index in it.workRowIndexes } ?: return null
  return workDisclosureKey(span)
}

private fun List<ChatTimelineItem>.readingIndex(
  state: ChatReaderState,
  olderComplete: Boolean,
  historyRows: List<ChatTimelineItem>,
): Int {
  val items = this
  val index = items.indexOfFirst { chatTimelineItemKey(it) == state.readingItemKey }
  if (state.readingItemVersion == null && state.readingItemCanonicalVersion == null) {
    if (index >= 0 || state.readingItemKey?.startsWith("worked:") != true) return index
    return items.indexOfFirst { it is ChatTimelineItem.WorkedSummary && "worked:${it.identity.id}" == state.readingItemKey }
  }
  if (index >= 0) {
    when (val item = items[index]) {
      is ChatTimelineItem.ToolActivity -> Unit
      is ChatTimelineItem.Message -> if (item.message.timestampMs != null || item.matchesReadingVersion(state)) return index
      else -> return index
    }
  }
  state.readingItemCanonicalVersion?.let { canonicalVersion ->
    val canonicalIndex =
      items.indexOfFirst { item ->
        if (item is ChatTimelineItem.ToolActivity) item.containsSourceVersion(canonicalVersion, canonical = true) else chatTimelineItemCanonicalVersion(item) == canonicalVersion
      }
    if (canonicalIndex >= 0) return canonicalIndex
  }
  val version = state.readingItemVersion ?: return -1
  items.indices
    .singleOrNull { index ->
      val item = items[index]
      if (state.readingItemCanonicalVersion != null && chatTimelineItemCanonicalVersion(item) != null) return@singleOrNull false
      if (item is ChatTimelineItem.ToolActivity) return@singleOrNull item.containsSourceVersion(version, canonical = false)
      if (item is ChatTimelineItem.Message) item.matchesReadingVersion(state) else chatTimelineItemVersion(item) == version
    }?.let { return it }
  val reply = historyRows.clippedReply(state, olderComplete) ?: return -1
  return items.indexOfFirst { it is ChatTimelineItem.Message && it.historyIndex == reply.historyIndex }
}

internal fun ChatReaderState.onMissingReadingItem(timeline: ChatTimeline): ChatReaderTransition =
  if (
    previousPosition == null && readingItemVersion == null && readingItemCanonicalVersion == null && readingItemKey?.startsWith("message:") == true &&
    (latestContentVersion == null || latestContentVersion == timeline.latestContentVersion)
  ) {
    ChatReaderTransition(this)
  } else {
    initialChatReaderTransition(timeline, ownerSessionKey)
  }

internal fun shouldAbandonReadingRestore(
  historyLoading: Boolean,
  historyFromCache: Boolean,
): Boolean = !historyLoading && !historyFromCache

internal fun initialChatReaderTransition(
  timeline: ChatTimeline,
  ownerSessionKey: String? = null,
): ChatReaderTransition {
  val initialIndex = timeline.latestContentIndex
  return ChatReaderTransition(
    state =
      ChatReaderState(
        ownerSessionKey = ownerSessionKey,
        initialized = initialIndex != null,
        followTarget = initialIndex?.let { ChatScrollFollowTarget.LatestContent },
        latestUserMessageId = timeline.latestUserMessageId,
        latestUserMessageVersion = timeline.latestUserMessageVersion,
        latestContentVersion = timeline.latestContentVersion,
      ),
    scrollIndex = initialIndex,
  )
}

internal fun ChatReaderState.onTimelineChanged(
  timeline: ChatTimeline,
  historyLoading: Boolean = false,
): ChatReaderTransition {
  if (timeline.items.isEmpty()) {
    return ChatReaderTransition(
      state = if (historyLoading) this else ChatReaderState(ownerSessionKey = ownerSessionKey),
    )
  }
  if (timeline.latestContentVersion == latestContentVersion) {
    return ChatReaderTransition(state = this)
  }
  val updated =
    copy(
      latestUserMessageId = timeline.latestUserMessageId,
      latestUserMessageVersion = timeline.latestUserMessageVersion,
      latestContentVersion = timeline.latestContentVersion,
    )
  val previousUserStillPresent =
    if (latestUserMessageVersion == null) {
      latestUserMessageId == null
    } else {
      latestUserMessageId?.let(timeline::containsMessage) == true ||
        timeline.containsUserMessageVersion(latestUserMessageVersion)
    }
  if (!previousUserStillPresent) {
    return ChatReaderTransition(state = updated.copy(followTarget = null))
  }
  val hasNewUserTurn =
    timeline.latestUserMessageVersion != null && timeline.latestUserMessageVersion != latestUserMessageVersion
  if (hasNewUserTurn && followTarget != null) {
    // A live turn follows the bottom so the reply streams into view (parity with the
    // iOS reader). Re-pinning the prompt here would hide the reply
    // below the fold behind a jump pill.
    return updated.jumpToLatest(timeline)
  }

  val target = followTarget
  if (target == null) {
    return ChatReaderTransition(state = updated.copy(hasNewerContent = true))
  }

  val targetIndex = timeline.indexForFollowTarget(target)
  return ChatReaderTransition(
    state =
      updated.copy(
        hasNewerContent = target == ChatScrollFollowTarget.ReadAnchor && targetIndex != timeline.latestContentIndex,
      ),
    scrollIndex = targetIndex,
  )
}

internal fun ChatReaderState.onViewportChanged(
  index: Int,
  offset: Int,
  timeline: ChatTimeline,
  targetTolerancePx: Int,
): ChatReaderState {
  val nextTarget =
    if (index == timeline.latestContentIndex && offset <= targetTolerancePx) {
      ChatScrollFollowTarget.LatestContent
    } else {
      null
    }
  return copy(
    followTarget = nextTarget,
    hasNewerContent = nextTarget == null && timeline.latestContentIndex != null,
  )
}

private fun ChatReaderState.withReadingPosition(
  item: ChatTimelineItem?,
  offset: Int,
  disclosure: ChatToolDisclosure? = null,
  textTail: Int? = null,
  textRun: Int = -1,
): ChatReaderState {
  val tools = (item as? ChatTimelineItem.ToolActivity)?.tools.orEmpty()
  val toolLimit = disclosure?.limit ?: 0
  return copy(
    readingItemKey = item?.let(::chatTimelineItemKey),
    readingTailHeight = disclosure?.showAllHeight(tools.size) ?: textTail,
    readingTextRun = textRun,
    readingToolLimit = toolLimit,
    readingToolBoundary = tools.getOrNull(minOf(toolLimit, tools.size) - 1)?.key,
    readingOffset = offset,
    previousPosition = null,
    readingItemVersion = null,
    readingItemCanonicalVersion = null,
    readingWindowSize = 0,
  )
}

internal fun ChatReaderState.jumpToLatest(timeline: ChatTimeline): ChatReaderTransition =
  ChatReaderTransition(
    state =
      withReadingPosition(null, 0).copy(
        followTarget = ChatScrollFollowTarget.LatestContent,
        hasNewerContent = false,
        latestUserMessageId = timeline.latestUserMessageId,
        latestUserMessageVersion = timeline.latestUserMessageVersion,
        latestContentVersion = timeline.latestContentVersion,
      ),
    scrollIndex = timeline.latestContentIndex ?: timeline.readAnchorIndex,
    animated = true,
  )

private fun ChatTimeline.indexForFollowTarget(target: ChatScrollFollowTarget): Int? =
  when (target) {
    ChatScrollFollowTarget.ReadAnchor -> readAnchorIndex
    ChatScrollFollowTarget.LatestContent -> latestContentIndex
  }

private fun ChatTimeline.containsMessage(id: String): Boolean = items.any { it is ChatTimelineItem.Message && it.message.id == id }
