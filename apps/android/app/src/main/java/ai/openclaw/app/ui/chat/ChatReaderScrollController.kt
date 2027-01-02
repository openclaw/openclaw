package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatHistoryPart
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.stopScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.platform.LocalDensity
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

internal fun createChatReaderStateSaver(expectedSessionKey: String? = null) =
  listSaver<ChatReaderState, Any>(
    save = { state ->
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
        state.readingItemKey.orEmpty(),
        state.readingOffset,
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
      if (expectedSessionKey == null || restored.ownerSessionKey == expectedSessionKey) restored else ChatReaderState(ownerSessionKey = expectedSessionKey)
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

@Composable
internal fun rememberChatReaderAnchors(sessionKey: String): ChatReaderAnchors {
  val listState = key(sessionKey) { rememberLazyListState() }
  return remember(listState) { ChatReaderAnchors(listState) }
}

@Composable
internal fun rememberChatReaderScrollController(
  sessionKey: String,
  timeline: ChatTimeline,
  historyLoading: Boolean,
  localSendAdmission: String? = null,
  anchors: ChatReaderAnchors = rememberChatReaderAnchors(sessionKey),
  historyPaging: ChatHistoryPaging = ChatHistoryPaging(),
  arriving: ChatReturnPoint? = null,
  onArrived: () -> Unit = {},
  onLoadOlderHistory: () -> Unit = {},
): ChatReaderScrollController {
  val listState = checkNotNull(anchors.listState)
  val scope = key(sessionKey) { rememberCoroutineScope() }
  val targetTolerancePx = with(LocalDensity.current) { 24.dp.roundToPx() }
  val jumpDistancePx = with(LocalDensity.current) { 48.dp.roundToPx() }
  val itemIndexOffset = if (historyPaging.hasNewer) 1 else 0
  val currentOnLoadOlderHistory by rememberUpdatedState(onLoadOlderHistory.takeIf { historyPaging.hasOlder && !historyPaging.loading && !(historyPaging.failed && historyPaging.part == ChatHistoryPart.Older) })
  val currentTimeline by rememberUpdatedState(timeline)
  val currentItemIndexOffset by rememberUpdatedState(itemIndexOffset)
  val readerStateSaver = remember(sessionKey) { createChatReaderStateSaver(sessionKey) }
  var readerState by
    rememberSaveable(sessionKey, stateSaver = readerStateSaver) {
      mutableStateOf(ChatReaderState(ownerSessionKey = sessionKey))
    }
  var isUserScrolling by remember(sessionKey) { mutableStateOf(false) }
  var jumping by remember(sessionKey) { mutableStateOf(false) }
  var transcriptDrag by remember(listState) { mutableStateOf<DragInteraction.Start?>(null) }
  var restoring by remember(sessionKey) { mutableStateOf(readerState.readingItemKey != null && readerState.followTarget == null) }

  val navigation =
    remember(scope, anchors) {
      ChatReaderNavigation(scope, anchors) {
        // Explicit reading replaces the gesture; its idle must not restore following.
        // The viewport still hides Jump while the latest content remains visible.
        isUserScrolling = false
        transcriptDrag = null
        restoring = false
        readerState = readerState.copy(followTarget = null, hasNewerContent = true)
      }
    }

  DisposableEffect(navigation) {
    onDispose {
      navigation.retire()
      navigation.anchors.clearReading()
    }
  }
  val cancelReturn by rememberUpdatedState(onArrived.takeIf { arriving != null })
  LaunchedEffect(navigation) {
    listState.interactionSource.interactions.collect { interaction ->
      if (interaction is DragInteraction.Start) {
        cancelReturn?.invoke()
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
          if (transition.animated) {
            listState.glideToItem(index + currentItemIndexOffset)
          } else {
            listState.scrollToItem(index + currentItemIndexOffset)
          }
        }.join()
    }

  SideEffect {
    if (restoring || readerState.followTarget != null || listState.isScrollInProgress) return@SideEffect
    val key = readerState.readingItemKey?.takeIf { it.startsWith("question:") } ?: return@SideEffect
    val first = listState.firstVisibleItemIndex
    val visible = listState.layoutInfo.visibleItemsInfo
    if (visible.none { it.index == first && it.key == key }) return@SideEffect
    if (timeline.items.any { it is ChatTimelineItem.QuestionPrompt && chatTimelineItemKey(it) == key }) return@SideEffect
    val next = visible.firstOrNull { it.index == first + 1 } ?: return@SideEffect
    val index = timeline.items.indexOfFirst { chatTimelineItemKey(it) == next.key }
    if (index >= 0) listState.requestScrollToItem(index + currentItemIndexOffset, -next.offset)
  }

  // Explicit local admission resumes following; remote user turns never do.
  LaunchedEffect(sessionKey, localSendAdmission) {
    if (localSendAdmission != null) applyTransition(readerState.jumpToLatest(currentTimeline))
  }

  // LazyList's saver stores an index, which can point at another row after live
  // updates during recreation. Restore a stable row key before resuming observation.
  LaunchedEffect(sessionKey, timeline, historyLoading) {
    if (!restoring || timeline.items.isEmpty()) return@LaunchedEffect
    val index = timeline.items.indexOfFirst { chatTimelineItemKey(it) == readerState.readingItemKey }
    if (index >= 0) {
      navigation
        .launch(this, automatic = true) {
          listState.scrollToItem(index + currentItemIndexOffset, readerState.readingOffset)
        }.join()
    }
    if (index >= 0 || !historyLoading) restoring = false
  }

  if (!readerState.initialized) {
    val initial = initialChatReaderTransition(timeline, ownerSessionKey = sessionKey)
    if (!restoring && initial.scrollIndex != null) {
      SideEffect {
        listState.requestScrollToItem(initial.scrollIndex + itemIndexOffset)
        readerState = initial.state
      }
    }
  } else {
    // Loading only changes empty-timeline transitions. A populated-history refresh
    // must not cancel a moving scroll after its content version has been recorded.
    LaunchedEffect(sessionKey, timeline, historyLoading && timeline.items.isEmpty()) {
      applyTransition(readerState.onTimelineChanged(timeline, historyLoading))
    }
  }

  LaunchedEffect(sessionKey, timeline, historyLoading, historyPaging, arriving) {
    val point = arriving ?: return@LaunchedEffect
    val entry = point.entryId ?: return@LaunchedEffect onArrived()
    val index = timeline.items.indexOfFirst { it.sourceEntryId == entry }
    if (index >= 0) {
      navigation.launch(this) { listState.scrollToItem(index + currentItemIndexOffset, -point.offset) }.join()
    } else {
      if (historyLoading || historyPaging.loading) return@LaunchedEffect
      if (historyPaging.hasOlder && !historyPaging.failed) {
        onLoadOlderHistory()
        return@LaunchedEffect
      }
    }
    onArrived()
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
      val (scrolling, index, offset) = viewport
      val resizedToFit =
        previous != null && !previous.navigating && !previous.scrolling && previous.canScroll &&
          !viewport.canScroll && viewport.layout.totalItemsCount > 0 &&
          previous.layout.viewportSize != viewport.layout.viewportSize
      if (scrolling) {
        val item = currentTimeline.items.getOrNull(index - currentItemIndexOffset)
        if (item != null) readerState = readerState.copy(readingItemKey = chatTimelineItemKey(item), readingOffset = offset)
        navigation.anchors.clearReading()
        isUserScrolling = true
        readerState = readerState.copy(followTarget = null)
        if (transcriptDrag == null || !listState.lastScrolledForward) return@collect
        val oldestVisible =
          viewport.layout.visibleItemsInfo
            .lastOrNull()
            ?.index ?: return@collect
        if (viewport.layout.totalItemsCount - 1 - oldestVisible <= ChatHistoryPrefetchThresholdItems) {
          currentOnLoadOlderHistory?.invoke()
        }
        return@collect
      } else if (isUserScrolling || resizedToFit) {
        isUserScrolling = false
        readerState = readerState.onViewportChanged(index - currentItemIndexOffset, offset, currentTimeline, targetTolerancePx)
      }
      if (readerState.followTarget == null) {
        val item = currentTimeline.items.getOrNull(index - currentItemIndexOffset)
        if (item != null) readerState = readerState.copy(readingItemKey = chatTimelineItemKey(item), readingOffset = offset)
      }
      if (readerState.followTarget != null) {
        navigation.anchors.clearReading()
      } else {
        val replyIndex = navigation.anchors.offscreenReplyIndex(currentTimeline)
        if (replyIndex == null && !navigation.anchors.needsCorrection()) return@collect
        navigation
          .launch(this, automatic = true) {
            if (replyIndex != null) listState.scrollToItem(replyIndex + currentItemIndexOffset)
            listState.scroll {
              if (readerState.followTarget == null) navigation.anchors.correct(::scrollBy)
            }
          }.join()
      }
    }
  }

  // reverseLayout puts the latest tail at the viewport start.
  // This geometry must not change follow intent.
  val awayFromLatest by
    remember(listState, jumpDistancePx) {
      derivedStateOf {
        val layoutInfo = listState.layoutInfo
        val latestItem = layoutInfo.visibleItemsInfo.firstOrNull { it.index == currentTimeline.latestContentIndex?.plus(currentItemIndexOffset) }
        latestItem?.let { -it.offset > jumpDistancePx } ?: listState.canScrollBackward
      }
    }
  return ChatReaderScrollController(
    listState = listState,
    showJumpToLatest =
      readerState.initialized && timeline.items.isNotEmpty() && awayFromLatest &&
        (readerState.hasNewerContent || readerState.followTarget == null || jumping),
    jumpToLatest = {
      navigation.retire()
      scope.launch(start = CoroutineStart.UNDISPATCHED) {
        jumping = true
        try {
          applyTransition(readerState.jumpToLatest(currentTimeline))
        } finally {
          jumping = false
        }
      }
    },
    navigation = navigation,
    nestedScrollConnection = nestedScroll,
  )
}

private val JumpEasing = Easing { 1f - (1f - it) * (1f - it) * (1f - it) }
private const val JumpGlideItems = 12

private suspend fun LazyListState.glideToItem(index: Int) {
  if (firstVisibleItemIndex - index > JumpGlideItems) scrollToItem(index + JumpGlideItems)
  scroll {
    var progress = 0f
    animate(initialValue = 0f, targetValue = 1f, animationSpec = tween(durationMillis = 260, easing = JumpEasing)) { value, _ ->
      if (value > progress) {
        scrollBy(-layoutInfo.distanceTo(index) * (value - progress) / (1f - progress))
        progress = value
      }
    }
  }
  scrollToItem(index)
}

private fun LazyListLayoutInfo.distanceTo(index: Int): Float {
  visibleItemsInfo.firstOrNull { it.index == index }?.let { return -it.offset.toFloat() }
  val first = visibleItemsInfo.firstOrNull() ?: return 0f
  val last = visibleItemsInfo.last()
  val averageSize = (last.offset + last.size - first.offset).toFloat() / visibleItemsInfo.size
  return (first.index - index) * averageSize - first.offset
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
