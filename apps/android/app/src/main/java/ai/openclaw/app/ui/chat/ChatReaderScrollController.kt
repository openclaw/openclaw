package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatHistoryPaging
import android.view.ViewTreeObserver
import androidx.compose.foundation.gestures.stopScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch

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
)

internal fun createChatReaderStateSaver(
  expectedSessionKey: String? = null,
  readingPosition: () -> Pair<String, Int>? = { null },
) = listSaver<ChatReaderState, Any>(
  save = { state ->
    val reading = if (state.followTarget == null) readingPosition() else null
    listOf(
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
      reading?.first ?: state.readingItemKey.orEmpty(),
      reading?.second ?: state.readingOffset,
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
      )
    restored.takeIf { expectedSessionKey == null || it.ownerSessionKey == expectedSessionKey }
  },
)

internal data class ChatReaderTransition(
  val state: ChatReaderState,
  val scrollIndex: Int? = null,
  val animated: Boolean = false,
)

internal data class ChatReaderScrollController(
  val listState: LazyListState,
  val viewportModifier: Modifier,
  val showJumpToLatest: Boolean,
  val jumpToLatest: () -> Unit,
  val navigation: ChatReaderNavigation,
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
  val anchors: ChatReaderAnchors = ChatReaderAnchors(null),
  private val pauseFollowing: () -> Unit = {},
) {
  private val listState = anchors.listState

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

private const val ChatHistoryPrefetchThresholdItems = 6

internal val ChatReaderContentPadding = PaddingValues(top = 6.dp, bottom = 3.dp)

private val ChatReaderAnchorsSaver =
  listSaver<ChatReaderAnchors, Int>(
    save = { anchors ->
      anchors.restoredPosition ?: checkNotNull(anchors.listState).layoutInfo.let { info ->
        val item = info.readingItem()
        if (item == null) listOf(0, 0) else listOf((info.totalItemsCount - 2 - item.index).coerceAtLeast(0), (item.offset + item.size - info.contentHeight).coerceAtLeast(0))
      }
    },
    restore = { ChatReaderAnchors(LazyListState(), restoredPosition = it) },
  )

private val LazyListLayoutInfo.contentHeight: Int get() = viewportEndOffset - afterContentPadding

private fun LazyListLayoutInfo.readingItem() = visibleItemsInfo.lastOrNull { it.key != "reader-tail" && it.offset < contentHeight } ?: visibleItemsInfo.lastOrNull { it.key != "reader-tail" }

private suspend fun LazyListState.restoreReadingPosition(
  index: Int,
  offset: Int,
) {
  scrollToItem(index)
  val info = layoutInfo
  val item = info.visibleItemsInfo.firstOrNull { it.index == index } ?: return
  scrollToItem(index, item.size - info.contentHeight - offset)
}

@Composable
internal fun rememberChatReaderAnchors(sessionKey: String): ChatReaderAnchors = key(sessionKey) { rememberSaveable(saver = ChatReaderAnchorsSaver) { ChatReaderAnchors(LazyListState()) } }

@Composable
internal fun rememberChatReaderScrollController(
  sessionKey: String,
  timeline: ChatTimeline,
  historyLoading: Boolean,
  localSendAdmission: String? = null,
  anchors: ChatReaderAnchors = rememberChatReaderAnchors(sessionKey),
  historyPaging: ChatHistoryPaging = ChatHistoryPaging(),
  onLoadOlderHistory: () -> Unit = {},
): ChatReaderScrollController {
  val listState = checkNotNull(anchors.listState)
  val scope = key(sessionKey) { rememberCoroutineScope() }
  val targetTolerancePx = with(LocalDensity.current) { 24.dp.roundToPx() }
  val contentPaddingPx = with(LocalDensity.current) { ChatReaderContentPadding.calculateTopPadding().roundToPx() + ChatReaderContentPadding.calculateBottomPadding().roundToPx() }
  val readerLayout = remember(timeline, historyPaging.hasNewer) { ChatReaderLayout(timeline, historyPaging.hasNewer) }
  val currentOnLoadOlderHistory by rememberUpdatedState(onLoadOlderHistory.takeIf { historyPaging.hasOlder && !historyPaging.loading && !historyPaging.failed })
  val currentTimeline by rememberUpdatedState(timeline)
  val currentLayout by rememberUpdatedState(readerLayout)
  val readerStateSaver =
    remember(sessionKey, listState) {
      createChatReaderStateSaver(sessionKey) {
        val info = listState.layoutInfo
        info.readingItem()?.let { row ->
          (row.key as? String)?.let { key ->
            key.takeUnless { it == "history-older" || it == "history-newer" }.orEmpty() to (row.offset + row.size - info.contentHeight).coerceAtLeast(0)
          }
        }
      }
    }
  var readerState by
    rememberSaveable(sessionKey, stateSaver = readerStateSaver) {
      mutableStateOf(ChatReaderState(ownerSessionKey = sessionKey))
    }
  var isUserScrolling by remember(sessionKey) { mutableStateOf(false) }
  var transcriptDrag by remember(listState) { mutableStateOf<DragInteraction.Start?>(null) }
  var restoring by remember(sessionKey) { mutableStateOf(anchors.restoredPosition != null || readerState.readingItemKey != null || readerState.followTarget != null) }

  val navigation =
    remember(scope, anchors) {
      ChatReaderNavigation(scope, anchors) {
        // Explicit reading replaces the gesture; its idle must not restore following.
        // The viewport still hides Jump while the latest content remains visible.
        isUserScrolling = false
        transcriptDrag = null
        restoring = false
        anchors.restoredPosition = null
        readerState = readerState.copy(followTarget = null, hasNewerContent = true)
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
      if (interaction is DragInteraction.Start) {
        navigation.pause()
        transcriptDrag = interaction
      } else if (interaction is DragInteraction.Cancel && interaction.start === transcriptDrag) {
        transcriptDrag = null
      }
    }
  }

  val nestedScroll =
    remember(sessionKey) {
      object : NestedScrollConnection {
        override fun onPreScroll(
          available: Offset,
          source: NestedScrollSource,
        ): Offset {
          // A code viewport can consume the whole drag without scrolling the transcript.
          // Its reader intent must still retire follow, without consuming the gesture.
          if (source == NestedScrollSource.UserInput && available.y != 0f) {
            navigation.anchors.invalidate()
            restoring = false
            anchors.restoredPosition = null
            readerState = readerState.copy(followTarget = null)
            // Bring-into-view also emits UserInput; do not cancel its own reveal.
            navigation.cancelAutomatic()
          }
          return Offset.Zero
        }

        override suspend fun onPreFling(available: Velocity): Velocity {
          val drag = transcriptDrag ?: return Velocity.Zero
          currentCoroutineContext().job.invokeOnCompletion {
            if (transcriptDrag === drag) transcriptDrag = null
          }
          return Velocity.Zero
        }
      }
    }

  suspend fun applyTransition(transition: ChatReaderTransition) =
    coroutineScope {
      readerState = transition.state
      if (transition.state.followTarget != null) navigation.anchors.clearReading()
      val index = transition.scrollIndex ?: return@coroutineScope
      navigation
        .launch(this, automatic = true) {
          if (transition.state.followTarget == ChatScrollFollowTarget.LatestContent) {
            val tailIndex = currentLayout.tailIndex
            val offset = -listState.layoutInfo.contentHeight.coerceAtLeast(0)
            if (transition.animated) listState.animateScrollToItem(tailIndex, offset) else listState.scrollToItem(tailIndex, offset)
            val currentOffset = -listState.layoutInfo.contentHeight.coerceAtLeast(0)
            if (readerState.followTarget == ChatScrollFollowTarget.LatestContent && (tailIndex != currentLayout.tailIndex || offset != currentOffset)) {
              listState.requestScrollToItem(currentLayout.tailIndex, currentOffset)
            }
          } else {
            listState.restoreReadingPosition(currentLayout.index(index), 0)
          }
        }.join()
    }

  // Explicit local admission resumes following; remote user turns never do.
  LaunchedEffect(sessionKey, localSendAdmission) {
    if (localSendAdmission != null) applyTransition(readerState.jumpToLatest(currentTimeline))
  }

  // LazyList's saver stores an index, which can point at another row after live
  // updates during recreation. Restore a stable row key before resuming observation.
  val restorationIndex = if (restoring) timeline.items.indexOfFirst { chatTimelineItemKey(it) == readerState.readingItemKey } else -1
  LaunchedEffect(sessionKey, restorationIndex, timeline.items.size, historyLoading) {
    val followTarget = readerState.followTarget
    if (!restoring || timeline.items.isEmpty() || followTarget == ChatScrollFollowTarget.LatestContent) return@LaunchedEffect
    val index = restorationIndex
    val raw = anchors.restoredPosition
    val physicalIndex = if (index >= 0) currentLayout.index(index) else raw?.let { currentLayout.restoredIndex(it[0]) }
    if (followTarget != null) {
      applyTransition(ChatReaderTransition(readerState, timeline.indexForFollowTarget(followTarget)))
    } else if (physicalIndex != null) {
      navigation
        .launch(this, automatic = true) {
          listState.restoreReadingPosition(physicalIndex, if (index >= 0) readerState.readingOffset else checkNotNull(raw)[1])
        }.join()
    }
    if (index >= 0 || !historyLoading || readerState.followTarget != null) {
      anchors.restoredPosition = null
      restoring = false
    }
  }

  SideEffect {
    val transition =
      if (readerState.initialized) {
        readerState.onTimelineChanged(timeline, historyLoading)
      } else {
        initialChatReaderTransition(timeline, ownerSessionKey = sessionKey)
      }
    val restoreLatest = restoring && transition.state.followTarget == ChatScrollFollowTarget.LatestContent && timeline.items.isNotEmpty()
    if (restoreLatest || (timeline.items.isEmpty() && !historyLoading)) {
      anchors.restoredPosition = null
      restoring = false
    }
    val request = if (restoreLatest) transition.copy(scrollIndex = timeline.latestContentIndex, animated = false) else transition
    if (request.scrollIndex != null && !request.animated && request.state.followTarget == ChatScrollFollowTarget.LatestContent &&
      !navigation.isNavigating && !listState.isScrollInProgress && !restoring
    ) {
      readerState = request.state
      navigation.anchors.clearReading()
      listState.requestScrollToItem(currentLayout.tailIndex, -listState.layoutInfo.contentHeight.coerceAtLeast(0))
    } else if (request.scrollIndex != null) {
      scope.launch(start = CoroutineStart.UNDISPATCHED) { applyTransition(request) }
    } else {
      readerState = request.state
    }
  }

  val view = LocalView.current
  val observer = view.viewTreeObserver
  val replyDrawListener =
    remember(navigation, view, observer) {
      object : ViewTreeObserver.OnPreDrawListener {
        override fun onPreDraw(): Boolean {
          if (anchors.hasPendingReply &&
            (!readerState.initialized || readerState.followTarget != null || restoring || navigation.isNavigating || listState.isScrollInProgress)
          ) {
            anchors.clearReading()
          }
          var snapped = false
          while (anchors.hasPendingReply) {
            val (index, offset) = anchors.settleReply(currentLayout) ?: break
            val request = navigation.launch(scope, automatic = true) { listState.scrollToItem(index, offset) }
            if (!request.isCompleted || request.isCancelled) {
              request.cancel()
              navigation.retire()
              anchors.clearReading()
              break
            }
            snapped = true
          }
          if (!anchors.hasPendingReply) {
            if (observer.isAlive) observer.removeOnPreDrawListener(this)
          } else if (snapped) {
            view.requestLayout()
          }
          return !anchors.hasPendingReply
        }
      }
    }
  DisposableEffect(replyDrawListener, observer) {
    onDispose { if (observer.isAlive) observer.removeOnPreDrawListener(replyDrawListener) }
  }
  SideEffect {
    if (anchors.hasPendingReply && observer.isAlive) {
      observer.removeOnPreDrawListener(replyDrawListener)
      observer.addOnPreDrawListener(replyDrawListener)
    }
  }

  LaunchedEffect(sessionKey) {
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
      val scrolling = viewport.scrolling
      val resizedToFit =
        previous != null && !previous.navigating && !previous.scrolling && previous.canScroll &&
          !viewport.canScroll && viewport.layout.totalItemsCount > 0 &&
          previous.layout.viewportSize != viewport.layout.viewportSize
      if (scrolling) {
        navigation.anchors.clearReading()
        isUserScrolling = true
        readerState = readerState.copy(followTarget = null)
        if (transcriptDrag == null || !listState.lastScrolledBackward) return@collect
        val oldestVisible =
          viewport.layout.visibleItemsInfo
            .firstOrNull()
            ?.index ?: return@collect
        if (oldestVisible <= ChatHistoryPrefetchThresholdItems) {
          currentOnLoadOlderHistory?.invoke()
        }
        return@collect
      } else if (isUserScrolling || resizedToFit) {
        isUserScrolling = false
        val readingItem = viewport.layout.readingItem()
        val readingOffset = readingItem?.let { (it.offset + it.size - viewport.layout.contentHeight).coerceAtLeast(0) } ?: 0
        readerState = readerState.onViewportChanged(readingItem?.let { currentTimeline.items.size - it.index } ?: -1, readingOffset, currentTimeline, targetTolerancePx)
      }
      if (readerState.followTarget != null) {
        navigation.anchors.clearReading()
        if (readerState.followTarget == ChatScrollFollowTarget.LatestContent && !latestTailVisible(listState, currentLayout)) {
          listState.requestScrollToItem(currentLayout.tailIndex, -viewport.layout.contentHeight.coerceAtLeast(0))
        }
      } else {
        if (navigation.anchors.hasPendingReply || !navigation.anchors.needsCorrection()) return@collect
        navigation
          .launch(this, automatic = true) {
            listState.scroll {
              if (readerState.followTarget == null) navigation.anchors.correct(::scrollBy)
            }
          }.join()
      }
    }
  }

  val latestContentHidden by
    remember(listState) {
      derivedStateOf { !latestTailVisible(listState, currentLayout) }
    }
  return ChatReaderScrollController(
    listState = listState,
    viewportModifier =
      Modifier
        .nestedScroll(nestedScroll)
        .layout { measurable, constraints ->
          Snapshot.withoutReadObservation {
            if (readerState.followTarget == ChatScrollFollowTarget.LatestContent && !navigation.isNavigating && !listState.isScrollInProgress && !restoring) {
              listState.requestScrollToItem(currentLayout.tailIndex, -(constraints.maxHeight - contentPaddingPx).coerceAtLeast(0))
            }
          }
          val placeable = measurable.measure(constraints)
          layout(placeable.width, placeable.height) { placeable.place(0, 0) }
        }.onGloballyPositioned(anchors::viewportPlaced),
    showJumpToLatest = readerState.hasNewerContent && timeline.items.isNotEmpty() && latestContentHidden,
    jumpToLatest = {
      navigation.retire()
      scope.launch(start = CoroutineStart.UNDISPATCHED) {
        applyTransition(readerState.jumpToLatest(currentTimeline))
      }
    },
    navigation = navigation,
  )
}

private fun latestTailVisible(
  listState: LazyListState,
  layout: ChatReaderLayout,
): Boolean {
  val info = listState.layoutInfo
  val latestIndex = layout.timeline.latestContentIndex ?: return false
  val latest = info.visibleItemsInfo.firstOrNull { it.index == layout.index(latestIndex) }
  return latest?.let { it.offset + it.size <= info.viewportEndOffset } ?: !listState.canScrollForward
}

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
    return ChatReaderTransition(
      state =
        updated.copy(
          followTarget = null,
          hasNewerContent = false,
        ),
    )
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

internal fun ChatReaderState.jumpToLatest(timeline: ChatTimeline): ChatReaderTransition =
  ChatReaderTransition(
    state = copy(followTarget = ChatScrollFollowTarget.LatestContent, hasNewerContent = false, readingItemKey = null, readingOffset = 0),
    scrollIndex = timeline.latestContentIndex ?: timeline.readAnchorIndex,
    animated = true,
  )

private fun ChatTimeline.indexForFollowTarget(target: ChatScrollFollowTarget): Int? =
  when (target) {
    ChatScrollFollowTarget.ReadAnchor -> readAnchorIndex
    ChatScrollFollowTarget.LatestContent -> latestContentIndex
  }

private fun ChatTimeline.containsMessage(id: String): Boolean = items.any { it is ChatTimelineItem.Message && it.message.id == id }
