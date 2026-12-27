package ai.openclaw.wear

import ai.openclaw.wear.shared.WearConnectionFailure
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearProxyCapability
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearReplyTextPage
import ai.openclaw.wear.shared.WearReplyTextStatus
import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import java.io.Serializable
import java.util.IdentityHashMap
import java.util.UUID

internal data class WearPendingReply(
  val runId: String,
  val retryable: Boolean = false,
  val terminalAwaitingHistory: WearReplyTerminal? = null,
  val stopRequested: Boolean = false,
)

internal data class WearDraftTarget(
  val phoneNodeId: String,
  val gatewayRoute: String?,
  val agentId: String?,
  val sessionKey: String,
) : Serializable

// A new invocation may carry exactly the same text and retry key. Keep its distinct instance.
internal class WearComposerDraft(
  val text: String,
  val attempt: WearSendAttempt? = null,
  val editedAfterSend: Boolean = false,
) : Serializable

// Match the phone composer's Activity saved-state budget. Keep whole records, including the
// original retry key/message, and give unresolved sends first claim on the checkpoint.
private const val MAX_SAVED_DRAFT_OWNERS = 16
private const val MAX_SAVED_DRAFT_CHARS = 64 * 1024

private fun Map<WearDraftTarget, WearComposerDraft>.checkpoint(): ArrayList<Pair<WearDraftTarget, WearComposerDraft>> {
  val saved = ArrayList<Pair<WearDraftTarget, WearComposerDraft>>()
  var remaining = MAX_SAVED_DRAFT_CHARS.toLong()
  val newestFirst = entries.reversed()
  for (pending in listOf(true, false)) {
    for ((owner, draft) in newestFirst) {
      if (saved.size == MAX_SAVED_DRAFT_OWNERS) break
      val attempt = draft.attempt
      if ((attempt != null) != pending) continue
      val chars =
        draft.text.length.toLong() + owner.phoneNodeId.length + owner.gatewayRoute.orEmpty().length + owner.agentId.orEmpty().length + owner.sessionKey.length +
          (attempt?.run { message.length.toLong() + idempotencyKey.length + phoneNodeId.length + sessionKey.length + gatewayRoute.orEmpty().length } ?: 0L)
      if (chars > remaining) continue
      remaining -= chars
      saved.add(owner to draft)
    }
  }
  saved.reverse()
  return saved
}

internal data class WearReplyAbort(
  val rpcRunId: String?,
  val replyRunId: String,
  val awaitingAck: Boolean = true,
)

internal enum class WearReplyOutcome {
  Final,
  Aborted,
  Error,

  // Confirmed Watch control completion: finish waiting without speaking transcript text.
  Canceled,
}

internal data class WearReplyHistory(
  val latestAssistantMessage: WearChatMessage?,
) {
  fun isSupersededBy(messages: List<WearChatMessage>): Boolean {
    val latest = messages.lastOrNull { it.role == "assistant" } ?: return false
    val previous = latestAssistantMessage ?: return true
    val boundaryIndex =
      messages.indexOfLast { message ->
        when {
          previous.id != null && message.id != null -> {
            previous.id == message.id
          }

          previous.idempotencyKey != null -> {
            previous.role == message.role && previous.idempotencyKey == message.idempotencyKey
          }

          previous.id == null && message.id == null && previous.timestamp != null && message.timestamp != null -> {
            previous.timestamp == message.timestamp && previous.role == message.role
          }

          else -> {
            previous == message
          }
        }
      }
    // In-place rewrites preserve identity; deletion may expose an older tail.
    // Require canonical ordering or a later timestamp, not merely a different ID.
    if (boundaryIndex >= 0) return messages.drop(boundaryIndex + 1).any { it.role == "assistant" }
    return previous.timestamp != null && latest.timestamp != null && latest.timestamp > previous.timestamp
  }
}

internal data class WearReplyTerminal(
  val sessionKey: String,
  val phoneNodeId: String?,
  val runId: String?,
  val outcome: WearReplyOutcome,
  val history: WearReplyHistory? = null,
  val message: WearChatMessage? = null,
)

private fun WearReplyTerminal.anchorHistory(messages: List<WearChatMessage>): WearReplyTerminal {
  if (history != null) return this
  val ownMessage =
    runId?.let { run -> messages.lastOrNull { it.replyOutcomeForRun(run) != null } }
      ?: message?.takeIf { it.role == "assistant" }?.id?.let { id ->
        messages.lastOrNull { it.role == "assistant" && it.id == id }
      }
  // Canonical presence establishes order. A bounded window without the own
  // message retains the first snapshot boundary rather than guessing its position.
  return copy(history = WearReplyHistory(ownMessage ?: messages.lastOrNull { it.role == "assistant" }))
}

internal data class WearCopyEditor(
  val target: WearDraftTarget,
  val original: WearSendAttempt,
)

internal data class WearLegacyTalkNotice(
  val phoneNodeId: String,
  val message: String,
)

internal data class WearUiState(
  val loading: Boolean = true,
  val connected: Boolean = false,
  val phoneNodeId: String? = null,
  val gatewayRoute: String? = null,
  val agents: List<WearAgent> = emptyList(),
  val activeAgentId: String? = null,
  val selectedModelRef: String? = null,
  val models: List<WearModel> = emptyList(),
  val modelCatalogRefreshFailed: Boolean = false,
  val proxyCapabilities: Set<WearProxyCapability> = emptySet(),
  val sessions: List<WearSession> = emptyList(),
  val selectedSession: WearSession? = null,
  val draftNotice: WearDraftNotice? = null,
  val copyEditor: WearCopyEditor? = null,
  val phoneActiveSessionKey: String? = null,
  // Navigation preference only. Chat events, input and drafts use selectedSession, never this hint.
  val sessionToRestore: WearSession? = null,
  val talkStartToRestore: WearRealtimeTalkSnapshot? = null,
  val legacyTalkNotice: WearLegacyTalkNotice? = null,
  val sessionSearchQuery: String? = null,
  val sessionSearchResults: List<WearSession> = emptyList(),
  val sessionSearchHasMore: Boolean = false,
  val sessionSearchNextOffset: Int? = null,
  val modelSearchQuery: String? = null,
  val modelSearchResults: List<WearModel> = emptyList(),
  val messages: List<WearChatMessage> = emptyList(),
  val streamText: String? = null,
  val activeRunId: String? = null,
  val sending: Boolean = false,
  val pendingReply: WearPendingReply? = null,
  val replyTerminal: WearReplyTerminal? = null,
  // A completed Watch send can precede the conversation's latest terminal.
  val replyCompletion: WearReplyTerminal? = null,
  val replyAbort: WearReplyAbort? = null,
  val realtimeTalk: WearRealtimeTalkSnapshot = WearRealtimeTalkSnapshot(),
  val talkStartFailed: Boolean = false,
  val realtimeCapturing: Boolean = false,
  val realtimePlaying: Boolean = false,
  val realtimeMouthLevel: Float = 0f,
  val realtimePlaybackFailure: WearTalkAudioFailure? = null,
  val talkBusy: Boolean = false,
  val talkStopping: Boolean = false,
  val controlBusy: Boolean = false,
  val failure: WearConversationFailure? = null,
  val agentPulse: WearAgentPulseSnapshot? = null,
  val agentPulseLoading: Boolean = false,
  val agentPulseFailure: WearConversationFailure? = null,
) {
  val conversationAgentId: String?
    get() = selectedSession?.agentId ?: activeAgentId

  val draftTarget: WearDraftTarget?
    get() {
      val session = selectedSession ?: return null
      return WearDraftTarget(session.phoneNodeId, session.gatewayRoute, conversationAgentId, session.key)
    }

  val pendingAbortRunId: String?
    get() = replyAbort?.takeIf { it.awaitingAck }?.replyRunId

  val hasActiveStream: Boolean
    get() = activeRunId != null || streamText != null

  val abortRunId: String?
    get() = activeRunId ?: pendingReply?.runId.takeIf { streamText == null }

  val canSubmitReply: Boolean
    get() = pendingAbortRunId == null && !sending && !hasActiveStream && (pendingReply == null || pendingReply.retryable)

  val conversationFailure: WearConversationFailure?
    get() = failure ?: WearConversationFailure.INTERNAL_ERROR.takeIf { replyTerminal?.outcome == WearReplyOutcome.Error }

  val contextChangeBusy: Boolean
    get() = controlBusy || talkBusy || realtimeTalk.active || realtimeCapturing || realtimePlaying
}

private fun WearUiState.displayedTalkStartFailure(): WearRealtimeTalkSnapshot? = realtimeTalk.takeIf { talkStartFailed && !it.active && it.status == WearRealtimeTalkStatus.ERROR }

private fun WearUiState.recoverableTalkStart(): WearRealtimeTalkSnapshot? = talkStartToRestore ?: displayedTalkStartFailure()

private fun WearUiState.pendingLegacyNotice(unansweredStart: WearRealtimeTalkSnapshot? = null): WearLegacyTalkNotice? {
  val target = selectedSession ?: sessionToRestore ?: return legacyTalkNotice
  if (target.gatewayRoute != null) return null
  return when {
    unansweredStart != null -> WearLegacyTalkNotice(target.phoneNodeId, unansweredStart.statusText)
    displayedTalkStartFailure() != null -> WearLegacyTalkNotice(target.phoneNodeId, "")
    else -> legacyTalkNotice
  }
}

internal fun WearUiState.resetForPhoneChange(
  nodeId: String?,
  unansweredStart: WearRealtimeTalkSnapshot? = null,
): WearUiState {
  val target = selectedSession ?: sessionToRestore
  val restore = target?.takeIf { it.gatewayRoute != null && (nodeId == null || it.phoneNodeId == nodeId) }
  val notice = pendingLegacyNotice(unansweredStart)
  return WearUiState(
    draftNotice = draftNotice,
    sessionToRestore = restore,
    talkStartToRestore = (unansweredStart ?: recoverableTalkStart())?.takeIf { restore != null },
    legacyTalkNotice = notice?.takeIf { nodeId == null || it.phoneNodeId == nodeId },
  )
}

internal fun WearUiState.retainTalkStartFor(
  session: WearSession?,
  phoneNodeId: String,
  connected: Boolean = true,
): WearUiState {
  val notice = (if (connected) legacyTalkNotice else pendingLegacyNotice())?.takeIf { it.phoneNodeId == phoneNodeId }
  if (connected && notice != null && session?.phoneNodeId == phoneNodeId && session.gatewayRoute == null) {
    return clearTalk().copy(talkStartFailed = true, realtimeTalk = WearRealtimeTalkSnapshot().startFailure(null, notice.message))
  }
  val target = selectedSession ?: sessionToRestore?.takeIf { it.gatewayRoute != null }
  val recovery = recoverableTalkStart()
  if (connected && target != null && wearTranscriptRequestIsCurrent(target, session, phoneNodeId)) {
    return if (recovery == null) this else copy(realtimeTalk = recovery, talkStartFailed = true, talkStartToRestore = null)
  }
  return clearTalk(
    recovery?.takeIf { !connected && target?.gatewayRoute != null && target.phoneNodeId == phoneNodeId },
    notice?.takeUnless { connected },
  )
}

private fun WearUiState.clearReplyState(): WearUiState =
  copy(
    sending = false,
    streamText = null,
    activeRunId = null,
    pendingReply = null,
    replyTerminal = null,
    replyCompletion = null,
    replyAbort = null,
  )

private fun WearUiState.clearSessionSearch(): WearUiState =
  copy(
    sessionSearchQuery = null,
    sessionSearchResults = emptyList(),
    sessionSearchHasMore = false,
    sessionSearchNextOffset = null,
  )

private fun WearUiState.clearTalk(
  restore: WearRealtimeTalkSnapshot? = null,
  notice: WearLegacyTalkNotice? = null,
): WearUiState =
  copy(
    realtimeTalk = WearRealtimeTalkSnapshot(),
    realtimePlaybackFailure = null,
    talkStartToRestore = restore,
    legacyTalkNotice = notice,
    talkStartFailed = false,
    talkBusy = false,
    talkStopping = false,
  )

private fun WearUiState.disconnected(): WearUiState {
  val target = selectedSession ?: sessionToRestore
  val restore = recoverableTalkStart()?.takeIf { target?.gatewayRoute != null }
  return clearSessionSearch()
    .clearReplyState()
    .clearTalk(restore, pendingLegacyNotice())
    .copy(
      connected = false,
      sessions = emptyList(),
      selectedSession = null,
      sessionToRestore = target,
    )
}

private fun WearUiState.clearConversationContext(): WearUiState =
  clearReplyState().clearSessionSearch().clearTalk().copy(
    modelSearchQuery = null,
    modelSearchResults = emptyList(),
    messages = emptyList(),
    models = emptyList(),
    modelCatalogRefreshFailed = false,
    agentPulse = null,
    agentPulseLoading = false,
    agentPulseFailure = null,
  )

internal fun WearUiState.switchAgentContext(agentId: String): WearUiState =
  clearConversationContext().copy(
    activeAgentId = agentId,
    sessions = emptyList(),
    selectedSession = null,
    sessionToRestore = null,
    phoneActiveSessionKey = null,
    selectedModelRef = null,
  )

internal fun WearUiState.switchSessionContext(session: WearSession): WearUiState =
  clearConversationContext().copy(
    selectedSession = session,
    selectedModelRef = session.modelRef,
    realtimeMouthLevel = 0f,
    talkBusy = false,
    talkStopping = false,
    failure = null,
  )

internal fun WearUiState.switchModelContext(modelRef: String): WearUiState {
  val currentSession = selectedSession ?: return this
  val updatedSession = currentSession.copy(modelRef = modelRef)
  return copy(
    selectedModelRef = modelRef,
    selectedSession = updatedSession,
    // The phone preserves the selected model in its bounded catalog slice.
    // A model change therefore invalidates the previous slice.
    models = emptyList(),
    modelCatalogRefreshFailed = false,
    modelSearchQuery = null,
    modelSearchResults = emptyList(),
    sessions = sessions.map { session -> if (session.key == updatedSession.key) updatedSession else session },
  )
}

internal fun WearUiState.containsModelRef(modelRef: String): Boolean =
  models.any { model -> model.ref == modelRef } ||
    modelSearchResults.any { model -> model.ref == modelRef }

private fun WearRealtimeTalkSnapshot.startFailure(
  attemptId: String?,
  recovery: String? = null,
) = WearRealtimeTalkSnapshot(
  attemptId = attemptId,
  status = WearRealtimeTalkStatus.ERROR,
  statusText = recovery.orEmpty(),
  conversation = conversation,
)

internal fun shouldAcceptWearTalkSnapshot(
  snapshot: WearRealtimeTalkSnapshot,
  attemptId: String?,
): Boolean = snapshot.attemptId != null && snapshot.attemptId == attemptId

internal data class WearTerminalChatTransition(
  val state: WearUiState,
  val reloadHistory: Boolean,
  val observedMessage: WearChatMessage? = null,
  val observedTerminal: WearReplyTerminal? = null,
)

private fun WearChatEvent.terminal(session: WearSession?): WearReplyTerminal? {
  if (session == null || sessionKey != session.key) return null
  val outcome =
    when (state) {
      "final" -> WearReplyOutcome.Final
      "aborted" -> WearReplyOutcome.Aborted
      "error" -> WearReplyOutcome.Error
      else -> return null
    }
  return WearReplyTerminal(session.key, session.phoneNodeId, runId, outcome, message = message.takeUnless { outcome == WearReplyOutcome.Error })
}

internal fun reduceWearTerminalChatEvent(
  current: WearUiState,
  event: WearChatEvent,
): WearTerminalChatTransition {
  val terminal = event.terminal(current.selectedSession) ?: return WearTerminalChatTransition(state = current, reloadHistory = false)
  // Abort broadcasts can arrive before their partial transcript message is persisted.
  val finalMessage = terminal.message
  val preservedState =
    finalMessage?.let { message ->
      current.copy(messages = mergeEventMessage(current.messages, message))
    } ?: current
  // A send's idempotency key is its Gateway client run ID, including before
  // the first delta. A completed terminal is an outcome, not a live run owner.
  // An anonymous live stream still requires history to resolve identity.
  val ownedRunId = current.abortRunId
  val pending = current.pendingReply?.takeIf { it.runId == event.runId }
  val completion = terminal.takeIf { pending != null } ?: current.replyCompletion
  val foreignRun = ownedRunId != null && event.runId != null && ownedRunId != event.runId
  val hasLiveReply = ownedRunId != null || current.streamText != null
  val unknownRun = hasLiveReply && (ownedRunId == null || event.runId == null)
  if (foreignRun || unknownRun) {
    // A foreign or unidentified terminal cannot clear the visible stream.
    // Retain the Watch send's own terminal; history resolves anonymous activity.
    val reloadHistory = unknownRun || pending != null
    return WearTerminalChatTransition(
      state =
        preservedState.copy(
          pendingReply = pending?.copy(retryable = false, terminalAwaitingHistory = terminal) ?: current.pendingReply,
          replyCompletion = completion,
        ),
      reloadHistory = reloadHistory,
      observedMessage = finalMessage.takeIf { reloadHistory },
      observedTerminal = terminal,
    )
  }
  return WearTerminalChatTransition(
    state =
      preservedState.copy(
        streamText = if (terminal.outcome == WearReplyOutcome.Final && finalMessage == null) current.streamText else null,
        activeRunId = null,
        pendingReply = current.pendingReply?.takeUnless { it.runId == event.runId },
        replyTerminal = terminal,
        replyCompletion = completion,
      ),
    reloadHistory = true,
    observedMessage = finalMessage,
    observedTerminal = terminal,
  )
}

internal fun WearTranscript.terminalFor(runId: String): WearReplyTerminal? =
  messages.asReversed().firstNotNullOfOrNull { message ->
    message.replyOutcomeForRun(runId)?.let { outcome ->
      WearReplyTerminal(sessionKey, phoneNodeId, runId, outcome, message = message)
    }
  } ?: when (runId) {
    completedRunId -> WearReplyTerminal(sessionKey, phoneNodeId, runId, WearReplyOutcome.Final)
    abortedRunId -> WearReplyTerminal(sessionKey, phoneNodeId, runId, WearReplyOutcome.Aborted)
    failedRunId -> WearReplyTerminal(sessionKey, phoneNodeId, runId, WearReplyOutcome.Error)
    else -> null
  }

internal fun WearUiState.reconcileReplyHistory(transcript: WearTranscript): WearUiState {
  val pending =
    pendingReply
      ?.takeIf {
        transcript.sessionKey == selectedSession?.key && transcript.phoneNodeId == phoneNodeId
      }
  val recoveredTerminal = pending?.let { transcript.terminalFor(it.runId) }
  val retirePending =
    pending != null && !pending.retryable && !sending && pendingAbortRunId == null && !hasActiveStream &&
      transcript.resolvedInputRunId == pending.runId &&
      (transcript.completedRunId != null || transcript.abortedRunId != null || transcript.failedRunId != null)
  val pendingTerminal = (pendingReply?.terminalAwaitingHistory ?: recoveredTerminal)?.takeIf { !hasActiveStream }
  val completion =
    (replyCompletion ?: pendingReply?.terminalAwaitingHistory ?: recoveredTerminal)
      ?.takeIf { it.sessionKey == transcript.sessionKey && it.phoneNodeId == transcript.phoneNodeId }
      ?.let {
        if (it.history == null && (!hasActiveStream || (pendingReply == null && it.runId != null && it.runId == activeRunId))) {
          it.anchorHistory(transcript.messages)
        } else {
          it
        }
      }
  val observedTerminal = replyTerminal ?: pendingTerminal
  val terminal =
    observedTerminal
      ?.takeIf {
        it.sessionKey == transcript.sessionKey && it.phoneNodeId == transcript.phoneNodeId &&
          (!hasActiveStream || (it.runId != null && it.runId == activeRunId))
      }?.anchorHistory(transcript.messages)
      // The first accepted response may already contain a newer reply after
      // the terminal's own message; do not anchor the old outcome to that reply.
      ?.takeUnless { it.history?.isSupersededBy(transcript.messages) == true }
  val clearLiveReply = terminal != null || (completion?.history != null && completion.runId != null && completion.runId == activeRunId)
  return copy(
    // A lagging history response cannot resurrect the run we observed terminating.
    // A different identified run or an anonymous live snapshot supersedes that outcome.
    activeRunId = if (clearLiveReply) null else activeRunId,
    streamText = if (clearLiveReply) null else streamText,
    replyTerminal = terminal,
    replyCompletion = completion,
    pendingReply =
      pendingReply
        ?.takeUnless { retirePending }
        ?.takeUnless { it.runId == completion?.runId && completion.history != null }
        ?.let { if (it.runId == completion?.runId) it.copy(retryable = false) else it },
  ).reconcileReplyAbort()
}

private fun WearUiState.reconcileReplyAbort(): WearUiState {
  val request = replyAbort?.takeIf { !it.awaitingAck && it.rpcRunId == null } ?: return this
  val completion =
    replyCompletion?.takeIf {
      it.runId == request.replyRunId && it.sessionKey == selectedSession?.key && it.phoneNodeId == phoneNodeId
    } ?: return this
  // Session-wide aborted:true identifies no run. Only the captured reply's own
  // aborted terminal/history can cancel its feedback; Final/Error remain ordinary outcomes.
  val canceled = completion.outcome == WearReplyOutcome.Aborted
  return copy(
    replyAbort = null,
    replyCompletion = if (canceled) completion.copy(outcome = WearReplyOutcome.Canceled) else completion,
    pendingReply = pendingReply?.takeUnless { canceled && it.runId == request.replyRunId },
  )
}

internal class WearViewModel(
  application: Application,
  private val savedState: SavedStateHandle,
) : AndroidViewModel(application) {
  private val mutableDrafts = MutableStateFlow(savedState.get<ArrayList<Pair<WearDraftTarget, WearComposerDraft>>>("composerDraftSnapshot").orEmpty().toMap())
  val drafts = mutableDrafts.asStateFlow()

  private val app = application as WearApplication
  private val repository = app.gatewayRepository

  suspend fun readReply(
    target: WearReplyTarget,
    offset: Int,
    revision: String?,
  ): WearReplyTextPage {
    val generation = phoneRouteGeneration

    fun current(): Boolean {
      val state = mutableState.value
      return generation == phoneRouteGeneration && state.connected && state.phoneNodeId == target.phoneNodeId && state.selectedSession?.key == target.sessionKey &&
        state.conversationAgentId == target.agentId &&
        (target.attemptId == null || state.realtimeTalk.attemptId == target.attemptId)
    }
    if (current()) {
      val page = repository.replyText(target, offset, revision)
      if (current()) return page
    }
    return WearReplyTextPage(WearReplyTextStatus.Changed)
  }

  private val realtimeTalkClient = WearRealtimeTalkClient(app, repository)
  private val mutableState = MutableStateFlow(WearUiState())
  private val eventSequenceTracker = WearEventSequenceTracker()
  private val eventSourceTracker = WearEventSourceTracker()
  private val resyncEventBuffer = WearEventResyncBuffer()
  private val historyLoadTracker = WearHistoryLoadTracker()
  private val sendAttemptTracker = WearSendAttemptTracker()

  // A definite rejection of an in-flight copy says nothing about its original.
  private val originalsOfPendingCopies = IdentityHashMap<WearSendAttempt, WearPendingReply>()
  private val controlBusyOwner = WearControlBusyOwner()
  private var pendingNotificationSession: WearSession? = null
  private var loadJob: Job? = null
  private var sessionSearchJob: Job? = null
  private var phoneRouteGeneration = 0L
  private var agentPulsePollJob: Job? = null
  private var agentPulseVisible = false
  private var agentPulseRequestGeneration = 0L

  // Session switches clear the prior bounded catalog; only the matching phone/session may refill it.
  private var modelLoadJob: Job? = null
  private var modelSearchJob: Job? = null
  private var talkStartJob: Job? = null
  private var talkAttemptId: String? = null

  val state: StateFlow<WearUiState> = mutableState.asStateFlow()

  init {
    viewModelScope.launch {
      app.proxyClient.events.collect(::handleEvent)
    }
    viewModelScope.launch {
      app.proxyClient.preferredPhoneChanges.collect { reloadForPreferredPhone(it) }
    }
    viewModelScope.launch {
      realtimeTalkClient.channelFailure.collect { failure ->
        if (failure == null) {
          mutableState.update { it.copy(realtimePlaybackFailure = null) }
        } else {
          val starting = talkStartJob?.isActive == true
          val attemptId = talkAttemptId
          talkAttemptId = null
          mutableState.update {
            it.copy(
              realtimePlaybackFailure = failure,
              realtimeTalk =
                when {
                  it.talkStartFailed || it.realtimeTalk.status == WearRealtimeTalkStatus.ERROR -> it.realtimeTalk
                  starting -> it.realtimeTalk.startFailure(attemptId)
                  it.realtimeTalk.active && it.realtimeTalk.attemptId == attemptId -> WearRealtimeTalkSnapshot(conversation = it.realtimeTalk.conversation)
                  else -> WearRealtimeTalkSnapshot()
                },
              talkStartFailed = starting || it.talkStartFailed,
              realtimeCapturing = false,
              realtimePlaying = false,
              realtimeMouthLevel = 0f,
              talkBusy = false,
              talkStopping = false,
              failure = WearConversationFailure.INTERNAL_ERROR,
            )
          }
        }
      }
    }
    viewModelScope.launch {
      realtimeTalkClient.isCapturing.collect { capturing ->
        mutableState.update { it.copy(realtimeCapturing = capturing) }
      }
    }
    viewModelScope.launch {
      realtimeTalkClient.isPlaying.collect { playing ->
        mutableState.update { it.copy(realtimePlaying = playing) }
      }
    }
    viewModelScope.launch {
      realtimeTalkClient.mouthLevel.collect { level ->
        mutableState.update { it.copy(realtimeMouthLevel = level) }
      }
    }
    refresh()
  }

  fun refresh() {
    loadSessions()
  }

  fun refreshFromControls() {
    mutableState.update { state ->
      if (state.hasActiveStream) return@update state
      state.copy(
        selectedSession = state.selectedSession?.copy(phoneAgentIdAtNotificationOpen = null),
        sessionToRestore = state.sessionToRestore?.copy(phoneAgentIdAtNotificationOpen = null),
      )
    }
    refresh()
  }

  fun setAgentPulseVisible(visible: Boolean) {
    if (agentPulseVisible == visible) {
      if (visible && agentPulsePollJob?.isActive != true) {
        restartAgentPulsePolling()
      }
      return
    }
    agentPulseVisible = visible
    if (visible) {
      restartAgentPulsePolling()
    } else {
      invalidateAgentPulse(clearSnapshot = true)
    }
  }

  fun refreshAgentPulse() {
    if (!agentPulseVisible) return
    restartAgentPulsePolling()
  }

  fun openSession(session: WearSession) {
    val current = mutableState.value
    if (!current.connected || current.contextChangeBusy) return
    val selected = current.selectedSession
    if (selected?.key == session.key) {
      val requested = pendingNotificationSession ?: return
      if (wearTranscriptRequestIsCurrent(requested, selected, selected.phoneNodeId)) return
      pendingNotificationSession = null
      loadHistory(selected)
      return
    }
    pendingNotificationSession = null
    endRealtimeTalkForNavigation()
    cancelModelLoad()
    invalidateAgentPulse(clearSnapshot = true)
    sendAttemptTracker.retainForTarget(session.key, session.phoneNodeId, session.gatewayRoute)
    mutableState.update { it.switchSessionContext(session) }
    loadModels(session)
    loadHistory(session)
    restartAgentPulsePolling()
  }

  fun openNotificationSession(
    sessionKey: String,
    phoneNodeId: String,
    gatewayRoute: String,
  ) {
    endRealtimeTalkForNavigation()
    pendingNotificationSession = WearSession(sessionKey, null, null, false, phoneNodeId, gatewayRoute = gatewayRoute)
    loadSessions()
  }

  fun searchSessions(query: String) {
    if (WearProxyCapability.SessionSearchPagination !in mutableState.value.proxyCapabilities) return
    val normalized = query.trim()
    if (normalized.isEmpty()) return
    loadSessionSearch(normalized, offset = 0, append = false)
  }

  fun loadMoreSessionSearch() {
    val current = mutableState.value
    if (WearProxyCapability.SessionSearchPagination !in current.proxyCapabilities) return
    val query = current.sessionSearchQuery ?: return
    val offset = current.sessionSearchNextOffset ?: return
    if (!current.sessionSearchHasMore) return
    loadSessionSearch(query, offset = offset, append = true)
  }

  fun clearSessionSearch() {
    sessionSearchJob?.cancel()
    mutableState.update(WearUiState::clearSessionSearch)
  }

  fun searchModels(query: String) {
    if (WearProxyCapability.ModelCatalogSearch !in mutableState.value.proxyCapabilities) return
    val normalized = query.trim()
    if (normalized.isEmpty()) return
    mutableState.value.selectedSession?.let { session -> loadModels(session, normalized) }
  }

  fun clearModelSearch() {
    modelSearchJob?.cancel()
    modelSearchJob = null
    mutableState.update { it.copy(modelSearchQuery = null, modelSearchResults = emptyList()) }
  }

  private fun disconnectRealtimeTalk() {
    talkStartJob?.cancel()
    talkStartJob = null
    talkAttemptId = null
    realtimeTalkClient.disconnectLocal()
  }

  private fun endRealtimeTalkForNavigation() {
    if (talkStartJob?.isActive == true) {
      cancelPendingRealtimeTalkStart()
    } else if (mutableState.value.realtimeTalk.active) {
      stopRealtimeTalk()
    }
    talkAttemptId = null
  }

  fun cancelPendingRealtimeTalkStart() {
    if (talkStartJob?.isActive != true) return
    // Losing RESUMED revokes pending intent without changing an established call.
    // The canceled start still owns ambiguous phone-side Stop cleanup.
    disconnectRealtimeTalk()
    mutableState.update {
      val failure = it.displayedTalkStartFailure()
      it.copy(talkBusy = false, talkStopping = false, talkStartFailed = failure != null, realtimeTalk = failure ?: WearRealtimeTalkSnapshot())
    }
  }

  fun suspendRealtimeTalk() {
    cancelPendingRealtimeTalkStart()
    if (!mutableState.value.talkStopping && (mutableState.value.realtimeTalk.active || mutableState.value.realtimeCapturing)) {
      stopRealtimeTalk()
    } else {
      realtimeTalkClient.disconnectLocal()
    }
  }

  fun startRealtimeTalk() {
    val current = mutableState.value
    val selectedSession = current.selectedSession ?: return
    if (!current.connected || current.talkBusy || current.realtimeTalk.active) return
    val routeGeneration = phoneRouteGeneration
    val capabilities = current.proxyCapabilities
    val attemptId = "wear-${UUID.randomUUID()}"
    talkAttemptId = attemptId
    val startJob =
      viewModelScope.launch(start = CoroutineStart.LAZY) {
        mutableState.update {
          it.copy(
            talkBusy = true,
            talkStopping = false,
            talkStartFailed = false,
            realtimePlaybackFailure = null,
            failure = null,
            realtimeTalk =
              it.realtimeTalk.takeUnless { snapshot -> snapshot.status == WearRealtimeTalkStatus.ERROR }
                ?: WearRealtimeTalkSnapshot(conversation = it.realtimeTalk.conversation),
          )
        }
        try {
          val snapshot =
            realtimeTalkClient.start(
              selectedSession,
              attemptId,
              capabilities,
              canActivate = {
                val state = mutableState.value
                talkAttemptId == attemptId && state.connected && !state.talkStartFailed && isCurrentSessionAction(selectedSession, routeGeneration, state)
              },
              onFailure = { err ->
                if (talkStartJob === coroutineContext[Job]) recordTalkStartFailure(attemptId, err)
              },
            )
          if (talkStartJob !== coroutineContext[Job] || (snapshot != null && talkAttemptId != attemptId)) return@launch
          mutableState.update { it.copy(realtimeTalk = snapshot ?: it.realtimeTalk, talkBusy = false, talkStopping = false) }
        } finally {
          if (talkStartJob === coroutineContext[Job]) talkStartJob = null
        }
      }
    talkStartJob = startJob
    startJob.start()
  }

  private fun recordTalkStartFailure(
    attemptId: String,
    err: Throwable,
  ) {
    talkAttemptId = null
    val proxy = err as? WearProxyException
    val recovery =
      when (proxy?.code) {
        "talk_phone_active" -> app.getString(R.string.live_phone_active)
        "talk_provider_missing" -> app.getString(R.string.live_provider_missing)
        "talk_start_timeout" -> app.getString(R.string.live_start_timeout)
        "live_connection_failed" -> app.getString(R.string.live_connection_failed)
        "gateway_offline" -> app.getString(R.string.live_gateway_offline)
        "timeout" -> if (proxy.fromPhone) null else app.getString(R.string.live_start_timeout)
        "gateway_changed" -> app.getString(R.string.live_gateway_changed)
        "phone_ambiguous" -> app.getString(R.string.try_again)
        "phone_unavailable" -> if (proxy.fromPhone || proxy.phoneRouteRetained) null else app.getString(R.string.phone_unavailable)
        "action_rejected" -> proxy.message.takeUnless { it == "Real-Time Talk is unavailable" }
        else -> null
      }
    mutableState.update {
      it.copy(
        talkStartFailed = true,
        failure = err.toWearTalkFailure(),
        realtimeTalk = it.realtimeTalk.startFailure(attemptId, recovery),
      )
    }
  }

  fun stopRealtimeTalk() {
    if (mutableState.value.talkBusy) return
    val attemptId = talkAttemptId
    viewModelScope.launch {
      // The Watch has stopped locally even while the phone's Stop is pending.
      // Keep the transcript, but never project stale remote Listening/Speaking.
      mutableState.update {
        it.copy(
          talkBusy = true,
          talkStopping = true,
          realtimeTalk =
            WearRealtimeTalkSnapshot(
              attemptId = it.realtimeTalk.attemptId,
              conversation = it.realtimeTalk.conversation,
            ),
        )
      }
      try {
        val snapshot = realtimeTalkClient.stop()
        if (talkAttemptId != attemptId) return@launch
        if (talkAttemptId == snapshot.attemptId) talkAttemptId = null
        mutableState.update { it.copy(realtimeTalk = snapshot, talkBusy = false, talkStopping = false) }
      } catch (err: Throwable) {
        if (err is CancellationException) throw err
        if (talkAttemptId != attemptId) return@launch
        talkAttemptId = null
        realtimeTalkClient.disconnectLocal()
        mutableState.update {
          it.copy(
            realtimeTalk = WearRealtimeTalkSnapshot(),
            talkBusy = false,
            talkStopping = false,
            failure = err.toWearConversationFailure(),
          )
        }
      }
    }
  }

  fun beginInput(
    displayed: WearUiState,
    onExistingDraft: () -> Unit = {},
  ): Boolean {
    val target = displayed.draftTarget ?: return false
    if (!displayed.connected || target != state.value.draftTarget || savedState.get<WearDraftTarget>("inputTarget") != null) return false
    if (!drafts.value[target]?.text.isNullOrEmpty()) {
      onExistingDraft()
      return false
    }
    savedState["inputTarget"] = target
    return true
  }

  fun finishInput(text: String? = null): WearDraftTarget? {
    val origin = savedState.remove<WearDraftTarget>("inputTarget") ?: return null
    // Older phones only accept a session key. Their composer resolves the current chat on Send.
    val target = if (origin.gatewayRoute == null) state.value.draftTarget ?: return null else origin
    val newer = drafts.value[target]?.text
    if (!text.isNullOrBlank() && !newer.isNullOrEmpty() && newer != text) {
      // Input launched into an empty composer. Never replace or implicitly send an intervening edit.
      editDraft(target, "$newer\n\n$text")
      showDraftNotice(WearDraftNotice.Saved)
      return null
    }
    return target
  }

  fun editDraft(
    target: WearDraftTarget,
    text: String,
  ) {
    val old = drafts.value[target]
    if (old?.text == text) return
    setDraft(target, WearComposerDraft(text, old?.attempt, editedAfterSend = old?.attempt != null))
  }

  private fun setDraft(
    target: WearDraftTarget,
    draft: WearComposerDraft?,
  ) {
    // Without a Gateway identity this text could reappear in a different chat with the same key.
    if (target.gatewayRoute == null) return
    val live = LinkedHashMap(drafts.value)
    val previous = live.remove(target)?.attempt
    if (draft != null && (draft.text.isNotEmpty() || draft.attempt != null)) live[target] = draft
    mutableDrafts.value = live
    savedState["composerDraftSnapshot"] = live.checkpoint()
    // A settlement or a new invocation retires the notice for this particular attempt.
    if (previous != null && previous !== draft?.attempt && (state.value.draftNotice as? WearDraftNotice.Unconfirmed)?.attempt === previous) {
      dismissDraftNotice()
    }
  }

  private fun settleDraft(
    target: WearDraftTarget?,
    runId: String?,
    accepted: Boolean,
    terminal: WearReplyTerminal? = null,
  ) {
    val draft = drafts.value[target] ?: return
    if (target == null || runId == null) return
    if (accepted) confirmOriginalOfCopy(draft.attempt, runId, terminal)
    if (draft.attempt?.idempotencyKey != runId) return
    if (
      (terminal ?: state.value.replyCompletion)?.let { it.runId == runId && it.outcome == WearReplyOutcome.Error } == true &&
      state.value.replyAbort?.let { it.awaitingAck && it.rpcRunId == runId } == true
    ) {
      return
    }
    val editor = state.value.copyEditor
    val keepCopy = editor?.target == target && editor.original === draft.attempt
    val keepText = !accepted || terminal?.outcome == WearReplyOutcome.Error || draft.editedAfterSend || keepCopy
    setDraft(target, if (keepText) WearComposerDraft(draft.text) else null)
  }

  private fun confirmOriginalOfCopy(
    copy: WearSendAttempt?,
    runId: String?,
    terminal: WearReplyTerminal? = null,
  ) {
    if (copy == null) return
    val prior = originalsOfPendingCopies[copy] ?: return
    if (prior.runId == runId && prior.terminalAwaitingHistory?.outcome != WearReplyOutcome.Canceled) {
      originalsOfPendingCopies[copy] = prior.copy(retryable = false, terminalAwaitingHistory = terminal ?: prior.terminalAwaitingHistory)
    }
  }

  private fun showDraftNotice(notice: WearDraftNotice?) {
    mutableState.update { it.copy(draftNotice = notice) }
  }

  fun beginDraftCopy(
    target: WearDraftTarget,
    draft: WearComposerDraft,
  ) {
    val original = draft.attempt ?: return
    if (drafts.value[target] === draft) mutableState.update { it.copy(copyEditor = WearCopyEditor(target, original)) }
  }

  fun closeDraftCopy() {
    mutableState.update { it.copy(copyEditor = null) }
  }

  fun dismissDraftNotice() = showDraftNotice(null)

  fun sendReply(
    target: WearDraftTarget?,
    text: String,
    recoveryDraft: WearComposerDraft? = null,
    onOriginalRestored: (String) -> Unit = {},
    onAccepted: (String) -> Unit = {},
  ): Boolean {
    val normalized = text.trim()
    if (target == null || normalized.isEmpty()) return false
    val original = (recoveryDraft ?: drafts.value[target]?.takeIf { it.text.isEmpty() })?.attempt?.takeIf { it.message != normalized }
    if (recoveryDraft == null) {
      // Input returning from the keyboard belongs to the chat that opened it.
      editDraft(target, text)
    } else if (drafts.value[target] !== recoveryDraft) {
      return false
    }
    val current = mutableState.value
    val session = current.selectedSession.takeIf { target == current.draftTarget }
    val generation = phoneRouteGeneration
    val routed = target.gatewayRoute != null
    if (!routed && session == null) return false

    fun noticeForDraft(notice: WearDraftNotice) {
      if (routed) showDraftNotice(notice)
    }

    if (
      (session != null && (!current.connected || !current.canSubmitReply || current.controlBusy)) ||
      (current.phoneNodeId != null && current.phoneNodeId != target.phoneNodeId) ||
      (routed && current.connected && current.gatewayRoute == null)
    ) {
      noticeForDraft(drafts.value[target]?.attempt?.let { WearDraftNotice.Unconfirmed(it) } ?: WearDraftNotice.Saved)
      return false
    }
    // A background chat has no claim on the visible run/abort controls.
    val tracker = if (session == null) WearSendAttemptTracker() else sendAttemptTracker
    val restored = drafts.value[target]?.attempt?.takeIf { it.message == normalized }
    val pending = current.pendingReply.takeIf { session != null }
    val sendNewMessage = original != null && original.idempotencyKey == pending?.runId
    val attempt =
      if (pending == null || sendNewMessage) {
        tracker.begin(target.sessionKey, normalized, target.phoneNodeId, target.gatewayRoute, restored)
      } else {
        tracker.retry(pending.runId, target.sessionKey, normalized, target.phoneNodeId, target.gatewayRoute) ?: run {
          noticeForDraft(WearDraftNotice.Unconfirmed(drafts.value[target]?.attempt))
          return false
        }
      }
    if (original != null) originalsOfPendingCopies[attempt] = pending ?: WearPendingReply(original.idempotencyKey, retryable = true)
    val retryingUncertainDelivery = tracker.retryingUncertainDelivery
    // Sending the original again can leave a separately edited copy in the composer.
    val savedText = recoveryDraft?.text ?: text
    if (state.value.copyEditor?.target == target) mutableState.update { it.copy(copyEditor = null) }
    setDraft(target, WearComposerDraft(savedText, attempt, editedAfterSend = savedText.trim() != normalized))
    if (session != null) {
      mutableState.update {
        it.copy(sending = true, failure = null, pendingReply = WearPendingReply(attempt.idempotencyKey), replyTerminal = null, replyCompletion = null, replyAbort = null)
      }
      onAccepted(attempt.idempotencyKey)
    }

    fun ownsVisibleReply(state: WearUiState = mutableState.value): Boolean = session != null && state.draftTarget == target && isCurrentSessionAction(session, generation, state) && tracker.isCurrent(attempt)

    viewModelScope.launch {
      if (!routed && !ownsVisibleReply()) return@launch
      try {
        val outcome =
          try {
            repository.send(attempt)
          } catch (err: WearProxyException) {
            val pendingReply = state.value.pendingReply
            val stopped = ownsVisibleReply() && pendingReply?.runId == attempt.idempotencyKey && pendingReply.stopRequested
            if ((!err.cancelledInput && !err.failedInput) || !stopped) throw err
            WearReplyOutcome.Canceled
          }
        settleDraft(target, attempt.idempotencyKey, accepted = true)
        if (session == null || target != state.value.draftTarget) noticeForDraft(WearDraftNotice.Sent)
        if (session == null || !ownsVisibleReply()) return@launch
        tracker.markSucceeded(attempt)
        if (outcome != null) {
          mutableState.update { state ->
            state.copy(
              sending = false,
              pendingReply = state.pendingReply?.takeUnless { it.runId == attempt.idempotencyKey },
              replyAbort = state.replyAbort?.takeUnless { it.replyRunId == attempt.idempotencyKey },
              replyCompletion =
                state.replyCompletion ?: state.pendingReply?.takeIf { it.runId == attempt.idempotencyKey }?.let {
                  WearReplyTerminal(session.key, session.phoneNodeId, it.runId, outcome)
                },
            )
          }
        } else {
          mutableState.update { it.copy(sending = false) }
        }
        val observedOriginal = originalsOfPendingCopies[attempt]?.terminalAwaitingHistory?.message
        reloadHistoryIfSelected(session, generation, observedOriginal)
      } catch (err: CancellationException) {
        tracker.markAmbiguous(attempt)
        throw err
      } catch (err: Throwable) {
        val visible = ownsVisibleReply()
        val ownsAttempt = if (routed) drafts.value[target]?.attempt === attempt else visible
        if (!ownsAttempt) return@launch
        val terminalInput = err is WearProxyException && (err.cancelledInput || err.failedInput)
        if (terminalInput || (!retryingUncertainDelivery && err is WearProxyException && err.definitelyRejectedSend)) {
          val retryTerminalInput = terminalInput && retryingUncertainDelivery && (session == null || visible)
          val prior = originalsOfPendingCopies[attempt]
          val unconfirmed = original?.takeIf { prior?.retryable == true }
          if (unconfirmed == null) {
            if (tracker.isCurrent(attempt)) tracker.reset()
            settleDraft(target, attempt.idempotencyKey, accepted = false)
          } else {
            if (tracker.isCurrent(attempt)) tracker.restoreAmbiguous(unconfirmed)
            setDraft(target, WearComposerDraft(drafts.value.getValue(target).text, unconfirmed, editedAfterSend = true))
          }
          if (visible) {
            val restoredReply = prior?.takeIf { it.runId == pending?.runId }
            val pendingOriginal = restoredReply?.takeIf { it.terminalAwaitingHistory == null }
            mutableState.update { state ->
              state.copy(
                sending = false,
                pendingReply = pendingOriginal ?: state.pendingReply?.takeUnless { it.runId == attempt.idempotencyKey },
                replyCompletion = restoredReply?.terminalAwaitingHistory ?: state.replyCompletion,
                replyAbort = state.replyAbort?.takeUnless { it.replyRunId == attempt.idempotencyKey },
                failure = err.toWearConversationFailure(),
              )
            }
            restoredReply?.let { onOriginalRestored(it.runId) }
            val terminal = prior?.terminalAwaitingHistory
            if (terminal != null && session != null) reloadHistoryIfSelected(session, generation, terminal.message)
          }
          if (retryTerminalInput && sendReply(target, text, drafts.value[target], onOriginalRestored, onAccepted)) return@launch
          noticeForDraft(WearDraftNotice.Saved)
        } else {
          tracker.markAmbiguous(attempt)
          if (visible || target != state.value.draftTarget || session == null) noticeForDraft(WearDraftNotice.Unconfirmed(attempt))
          if (visible && session != null) recordFailureForSession(err, session, generation)
        }
      } finally {
        originalsOfPendingCopies.remove(attempt)
        mutableState.update { state ->
          if (ownsVisibleReply(state)) {
            state.copy(
              sending = false,
              pendingReply =
                state.pendingReply?.let { pending ->
                  if (pending.runId == attempt.idempotencyKey) {
                    pending.copy(retryable = tracker.isAmbiguous(attempt) && state.replyCompletion?.runId != pending.runId)
                  } else {
                    pending
                  }
                },
            )
          } else {
            state
          }
        }
      }
    }
    return true
  }

  fun abort() {
    val current = mutableState.value
    val session = current.selectedSession ?: return
    val routeGeneration = phoneRouteGeneration
    val runId = current.abortRunId
    val pendingReply =
      current.pendingReply
        ?: drafts.value[current.draftTarget]
          ?.attempt
          ?.takeIf { it.idempotencyKey == runId }
          ?.let { WearPendingReply(it.idempotencyKey) }
    val replyRunId =
      if (runId == null) {
        // An anonymous live projection may cover the pending Watch send, but
        // cannot retroactively cancel a completion known before this request.
        pendingReply?.runId?.takeUnless { it == current.replyCompletion?.runId }
      } else {
        val editedOriginal = drafts.value[current.draftTarget]?.attempt?.let(originalsOfPendingCopies::get)
        runId.takeIf { it == pendingReply?.runId || it == current.replyCompletion?.runId || it == editedOriginal?.runId }
      }
    val pendingAbort = current.replyAbort
    // A follow-up request cannot revoke an already accepted same-reply intent.
    val acceptedAbort = pendingAbort?.takeIf { !it.awaitingAck && it.rpcRunId == null && it.replyRunId == replyRunId }
    if (pendingAbort?.awaitingAck == true && (pendingAbort.replyRunId == replyRunId || (runId != null && pendingAbort.rpcRunId == runId))) return
    val activity = eventSequenceTracker.beginReadOnlyResponseRequest()
    val abort = replyRunId?.let { WearReplyAbort(rpcRunId = runId, replyRunId = it) }
    if (abort != null) {
      mutableState.update { state ->
        state.copy(replyAbort = abort, pendingReply = (state.pendingReply ?: pendingReply)?.let { if (it.runId == replyRunId) it.copy(stopRequested = true) else it })
      }
    }
    viewModelScope.launch {
      if (!isCurrentSessionAction(session, routeGeneration)) return@launch
      try {
        val aborted = repository.abort(session.key, runId, session.phoneNodeId)
        if (!isCurrentSessionAction(session, routeGeneration) || !mutableState.value.connected) return@launch
        if (abort != null && mutableState.value.replyAbort !== abort) return@launch
        if (aborted && runId != null) {
          val terminal = WearReplyTerminal(session.key, session.phoneNodeId, runId, WearReplyOutcome.Canceled)
          settleDraft(current.draftTarget, runId, accepted = true, terminal = terminal)
          val retired = sendAttemptTracker.retire(session.key, session.phoneNodeId, runId)
          mutableState.update { state ->
            state.copy(
              streamText = state.streamText.takeUnless { state.activeRunId == runId },
              activeRunId = state.activeRunId.takeUnless { it == runId },
              pendingReply = state.pendingReply?.takeUnless { it.runId == runId },
              replyAbort = state.replyAbort.takeUnless { it === abort },
              replyCompletion =
                if (state.pendingReply?.runId == runId || state.replyCompletion?.runId == runId) {
                  terminal
                } else {
                  state.replyCompletion
                },
              sending = if (retired) false else state.sending,
            )
          }
        } else if (aborted && abort != null) {
          mutableState.update { state ->
            if (state.replyAbort === abort) {
              state.copy(replyAbort = abort.copy(awaitingAck = false)).reconcileReplyAbort()
            } else {
              state
            }
          }
        }
        // The anonymous live projection still needs canonical history; its null
        // RPC target never identifies the captured reply. Older responses cannot
        // replace newer live activity.
        if (activity == eventSequenceTracker.beginReadOnlyResponseRequest()) {
          reloadHistoryIfSelected(session, routeGeneration)
        }
      } catch (err: Throwable) {
        if (err is CancellationException) throw err
        if ((abort == null || mutableState.value.replyAbort === abort) && activity == eventSequenceTracker.beginReadOnlyResponseRequest()) {
          recordFailureForSession(err, session, routeGeneration)
        }
      } finally {
        val state = mutableState.value
        if (abort != null && state.replyAbort === abort && isCurrentSessionAction(session, routeGeneration, state)) {
          mutableState.value =
            state
              .copy(
                replyAbort = acceptedAbort,
                pendingReply = state.pendingReply?.takeUnless { current.pendingReply == null && it.runId == replyRunId },
              ).reconcileReplyAbort()
          state.replyCompletion?.takeIf { it.runId == replyRunId }?.let { terminal ->
            settleDraft(current.draftTarget, replyRunId, accepted = true, terminal = terminal)
          }
        }
      }
    }
  }

  fun selectAgent(agentId: String) {
    val current = mutableState.value
    val phoneNodeId = current.phoneNodeId ?: return
    val routeGeneration = phoneRouteGeneration
    if (
      current.contextChangeBusy ||
      current.conversationAgentId == agentId ||
      WearProxyCapability.AgentControls !in current.proxyCapabilities
    ) {
      return
    }
    launchControlAction(phoneNodeId, routeGeneration, endLoadingOnFailure = true) {
      if (pendingNotificationSession != null) {
        pendingNotificationSession = null
        cancelLoad()
      }
      if (current.activeAgentId != agentId || repository.status(phoneNodeId).activeAgentId != agentId) {
        if (!isCurrentControlRoute(phoneNodeId, routeGeneration)) return@launchControlAction
        repository.selectAgent(agentId, phoneNodeId, current.proxyCapabilities)
      }
      if (!isCurrentControlRoute(phoneNodeId, routeGeneration)) return@launchControlAction
      mutableState.update { state ->
        if (!isCurrentControlRoute(phoneNodeId, routeGeneration, state)) return@update state
        sendAttemptTracker.reset()
        state.switchAgentContext(agentId)
      }
      refresh()
    }
  }

  fun selectModel(modelRef: String) {
    val current = mutableState.value
    val phoneNodeId = current.phoneNodeId ?: return
    val session = current.selectedSession ?: return
    val routeGeneration = phoneRouteGeneration
    if (
      current.contextChangeBusy ||
      current.selectedModelRef == modelRef ||
      !current.containsModelRef(modelRef) ||
      WearProxyCapability.ModelControls !in current.proxyCapabilities
    ) {
      return
    }
    launchControlAction(phoneNodeId, routeGeneration) {
      cancelModelLoad()
      val responseRequest = eventSequenceTracker.beginResponseRequest()
      val selection =
        repository.selectModel(
          sessionKey = session.key,
          modelRef = modelRef,
          phoneNodeId = phoneNodeId,
          capabilities = current.proxyCapabilities,
        )
      if (!isCurrentControlRoute(phoneNodeId, routeGeneration)) return@launchControlAction
      val currentSession = mutableState.value.selectedSession ?: return@launchControlAction
      if (!wearSessionRequestIsCurrent(session, currentSession, selection.phoneNodeId)) return@launchControlAction
      if (
        !eventSequenceTracker.isResponseCurrent(
          responseRequest,
          selection.eventStreamId,
          selection.eventSequence,
        )
      ) {
        // A response older than the accepted event stream cannot overwrite newer session state.
        loadSessions(selection.phoneNodeId)
        return@launchControlAction
      }
      val acceptedModelRef = selection.selectedModelRef
      val updatedSession = currentSession.copy(modelRef = acceptedModelRef)
      mutableState.update { state ->
        if (!isCurrentControlRoute(phoneNodeId, routeGeneration, state)) return@update state
        val selectedSession = state.selectedSession ?: return@update state
        if (!wearSessionRequestIsCurrent(session, selectedSession, selection.phoneNodeId)) return@update state
        state.switchModelContext(acceptedModelRef)
      }
      if (isCurrentControlRoute(phoneNodeId, routeGeneration)) {
        loadModels(updatedSession)
      }
    }
  }

  fun setGatewayEnabled(enabled: Boolean) {
    val current = mutableState.value
    val phoneNodeId = current.phoneNodeId ?: return
    val routeGeneration = phoneRouteGeneration
    if (
      current.controlBusy ||
      current.connected == enabled ||
      WearProxyCapability.GatewayControls !in current.proxyCapabilities
    ) {
      return
    }
    launchControlAction(phoneNodeId, routeGeneration, endLoadingOnFailure = true) {
      if (!enabled) {
        disconnectRealtimeTalk()
      }
      val status = repository.setGatewayEnabled(enabled, phoneNodeId, current.proxyCapabilities)
      if (!isCurrentControlRoute(phoneNodeId, routeGeneration)) return@launchControlAction
      mutableState.update { state ->
        if (!isCurrentControlRoute(phoneNodeId, routeGeneration, state)) return@update state
        applyWearGatewayControlStatus(state, status, enabled)
      }
      refresh()
    }
  }

  private fun rejectNotificationSession(message: String): Nothing {
    pendingNotificationSession = null
    throw WearProxyException("selection_not_found", message)
  }

  private fun loadSessions(
    expectedNodeId: String? = null,
    retryChangedGateway: Boolean = true,
  ) {
    val requestedSession = pendingNotificationSession
    sessionSearchJob?.cancel()
    invalidateAgentPulse(clearSnapshot = true)
    cancelLoad()
    cancelModelLoad()
    loadJob =
      viewModelScope.launch {
        mutableState.update { it.copy(loading = true, failure = null) }
        var selectionChanged = false
        try {
          val status = repository.status(if (requestedSession == null) expectedNodeId else null)
          val current = mutableState.value
          selectionChanged = !status.connected || status.phoneNodeId != current.phoneNodeId || status.gatewayRoute != current.gatewayRoute
          if (requestedSession != null &&
            (requestedSession.phoneNodeId != status.phoneNodeId || (status.connected && requestedSession.gatewayRoute != status.gatewayRoute))
          ) {
            rejectNotificationSession("The notification's phone or Gateway is not selected")
          }
          val agents =
            if (status.connected && WearProxyCapability.AgentControls in status.capabilities) {
              repository.agents(status.phoneNodeId, status.capabilities)
            } else {
              emptyList()
            }
          val previousSession = mutableState.value.selectedSession
          if (requestedSession == null && previousSession != null && previousSession.phoneNodeId != status.phoneNodeId) {
            loadJob = null
            reloadForPreferredPhone(status.phoneNodeId)
            return@launch
          }
          val remembered = mutableState.value.sessionToRestore?.takeIf { it.phoneNodeId == status.phoneNodeId }
          val preferredSession = requestedSession ?: previousSession ?: remembered
          val restoreAgentId = preferredSession?.phoneAgentIdAtNotificationOpen?.takeIf { it == status.activeAgentId }
          val fromNotification = requestedSession != null || restoreAgentId != null
          val sessionList =
            if (status.connected) {
              repository.sessions(
                expectedNodeId = status.phoneNodeId,
                selectedSession = preferredSession,
                fromNotification = fromNotification,
                expectedGatewayRoute = status.gatewayRoute,
                capabilities = status.capabilities,
              )
            } else {
              WearSessionList(
                sessions = emptyList(),
                eventStreamId = status.eventStreamId,
                eventSequence = status.eventSequence,
                phoneNodeId = status.phoneNodeId,
              )
            }
          if (status.connected && status.gatewayRoute != sessionList.gatewayRoute) {
            loadSessions(status.phoneNodeId, retryChangedGateway)
            return@launch
          }
          val activeSessionKey =
            remembered?.let { watchChat ->
              sessionList.sessions.firstOrNull { wearTranscriptRequestIsCurrent(watchChat, it, sessionList.phoneNodeId) }?.key
            }
          val statusActiveKey =
            coherentWearActiveSessionKey(
              statusAgentId = status.activeAgentId,
              statusSessionKey = status.activeSessionKey,
              sessionListAgentId = sessionList.activeAgentId,
            )
          val phoneActiveKey = if (sessionList.hasActiveSessionKey) sessionList.activeSessionKey else statusActiveKey
          val rosterAgentId = sessionList.activeAgentId ?: status.activeAgentId
          val retainedSession =
            preferredSession
              ?.takeIf { previous ->
                sessionList.selectedSessionValid &&
                  (restoreAgentId == null || restoreAgentId == rosterAgentId) &&
                  previous.gatewayRoute == sessionList.gatewayRoute &&
                  previous.phoneNodeId == sessionList.phoneNodeId &&
                  sessionList.sessions.none { session -> session.key == previous.key }
              }?.let { session ->
                val agentId = sessionList.selectedSessionAgentId ?: session.agentId
                session.copy(
                  agentId = agentId,
                  phoneAgentIdAtNotificationOpen = rosterAgentId.takeIf { fromNotification && agentId != null && it != agentId },
                )
              }
          val listedSessions = retainedSession?.let { listOf(it) + sessionList.sessions } ?: sessionList.sessions
          val projectedSessions =
            phoneActiveKey
              ?.takeIf { activeKey -> status.connected && listedSessions.none { session -> session.key == activeKey } }
              ?.let { activeKey ->
                listOf(
                  WearSession(
                    key = activeKey,
                    title = null,
                    updatedAt = null,
                    hasActiveRun = false,
                    phoneNodeId = sessionList.phoneNodeId,
                    agentId = sessionList.activeAgentId,
                    gatewayRoute = sessionList.gatewayRoute,
                  ),
                ) + listedSessions
              } ?: listedSessions
          val selectedSession =
            if (requestedSession != null) {
              listedSessions.firstOrNull { session -> wearTranscriptRequestIsCurrent(requestedSession, session, sessionList.phoneNodeId) }
                ?: if (status.connected) rejectNotificationSession("The notification's chat is unavailable") else null
            } else {
              projectedSessions.firstOrNull { session ->
                session.key == previousSession?.key && session.gatewayRoute == previousSession.gatewayRoute && session.phoneNodeId == previousSession.phoneNodeId
              }
                ?: projectedSessions.firstOrNull { session -> session.key == activeSessionKey }
                ?: retainedSession
                ?: projectedSessions.firstOrNull { session -> session.key == phoneActiveKey }
                ?: projectedSessions.firstOrNull()
            }
          selectionChanged =
            if (previousSession == null) selectedSession != null else !wearTranscriptRequestIsCurrent(previousSession, selectedSession, sessionList.phoneNodeId)
          val selectedModelRef =
            selectedSession?.modelRef
              ?: wearSelectedModelRef(selectedSession?.key, statusActiveKey, status.selectedModelRef)
          val modelList =
            if (
              status.connected &&
              selectedSession != null &&
              WearProxyCapability.ModelControls in status.capabilities &&
              WearProxyCapability.SessionScopedModelCatalog in status.capabilities
            ) {
              repository.models(
                expectedNodeId = status.phoneNodeId,
                capabilities = status.capabilities,
                sessionKey = selectedSession.key,
                selectedModelRef = selectedModelRef,
              )
            } else {
              WearModelList(
                models = emptyList(),
                eventStreamId = sessionList.eventStreamId,
                eventSequence = sessionList.eventSequence,
                phoneNodeId = sessionList.phoneNodeId,
              )
            }
          if (
            !wearSnapshotSourcesMatch(
              firstPhoneNodeId = sessionList.phoneNodeId,
              firstStreamId = sessionList.eventStreamId,
              secondPhoneNodeId = modelList.phoneNodeId,
              secondStreamId = modelList.eventStreamId,
            )
          ) {
            loadSessions(status.phoneNodeId, retryChangedGateway)
            return@launch
          }
          if (mutableState.value.selectedSession != previousSession) return@launch
          if (selectionChanged) disconnectRealtimeTalk()
          if (status.connected) {
            sendAttemptTracker.retainForTarget(selectedSession?.key, sessionList.phoneNodeId, selectedSession?.gatewayRoute)
          } else {
            markDisconnectedContext(status.phoneNodeId)
          }
          val pendingEvents =
            finishSequenceSnapshot(
              // sessions.list owns the state snapshot. models.list is fetched later and cannot
              // cover session or transcript events emitted between the two responses.
              streamId = sessionList.eventStreamId,
              sequence = sessionList.eventSequence,
              sourceNodeId = sessionList.phoneNodeId,
            )
          loadJob = null
          mutableState.update {
            val scoped = it.retainTalkStartFor(selectedSession, sessionList.phoneNodeId, status.connected)
            (if (selectionChanged || !status.connected) scoped.clearReplyState() else scoped).clearSessionSearch().copy(
              loading = false,
              connected = status.connected,
              failure = status.failure,
              phoneNodeId = status.phoneNodeId,
              gatewayRoute = status.gatewayRoute,
              agents = agents,
              activeAgentId = rosterAgentId ?: agents.firstOrNull(WearAgent::selected)?.id,
              selectedModelRef = selectedModelRef,
              models = modelList.models,
              modelCatalogRefreshFailed = modelList.refreshFailed,
              proxyCapabilities = status.capabilities,
              sessions = projectedSessions,
              selectedSession = selectedSession,
              phoneActiveSessionKey = phoneActiveKey,
              sessionToRestore = (previousSession ?: remembered)?.takeIf { !status.connected },
              modelSearchQuery = null,
              modelSearchResults = emptyList(),
              messages = if (selectionChanged || !status.connected) emptyList() else it.messages,
            )
          }
          pendingEvents.forEach(::handleEvent)
          if (status.connected && selectedSession != null) {
            loadHistory(selectedSession)
          } else {
            restartAgentPulsePolling()
          }
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          if (requestedSession != null && retryChangedGateway && err is WearProxyException && err.code == "gateway_changed") {
            loadSessions(retryChangedGateway = false)
            return@launch
          }
          if (requestedSession == null && err is WearProxyException && err.code == "phone_changed") {
            loadJob = null
            reloadForPreferredPhone(WearPhoneChange.Uncertain)
            return@launch
          }
          val current = mutableState.value
          if (!selectionChanged && !err.invalidatesTalkRoute() && talkStartJob?.isActive != true && (current.realtimeTalk.active || current.talkStopping)) {
            loadJob = null
            mutableState.update { it.copy(loading = false, failure = err.toWearTalkFailure()) }
            return@launch
          }
          disconnectRealtimeTalk()
          markDisconnectedContext(mutableState.value.phoneNodeId)
          mutableState.update {
            it.disconnected().copy(
              loading = false,
              phoneNodeId = null,
              gatewayRoute = null,
              agents = emptyList(),
              activeAgentId = null,
              selectedModelRef = null,
              models = emptyList(),
              modelCatalogRefreshFailed = false,
              proxyCapabilities = emptySet(),
              messages = emptyList(),
              failure = if (err is WearProxyException && err.code == "phone_changed") WearConversationFailure.NOT_FOUND else err.toWearConversationFailure(),
            )
          }
          loadJob = null
        }
      }
  }

  private fun loadHistory(
    session: WearSession,
    observedMessage: WearChatMessage? = null,
  ) {
    val requestedSession = pendingNotificationSession
    if (requestedSession != null && !wearTranscriptRequestIsCurrent(requestedSession, session, session.phoneNodeId)) return
    cancelLoad()
    val loadToken = historyLoadTracker.start(session.key)
    loadJob =
      viewModelScope.launch {
        mutableState.update { it.copy(loading = true, failure = null) }
        try {
          val current = mutableState.value
          val transcript =
            repository.history(
              session.key,
              session.phoneNodeId,
              session.gatewayRoute,
              inputRunId = current.pendingReply?.runId.takeIf { WearProxyCapability.ChatHistoryInputReceipt in current.proxyCapabilities },
            )
          val currentSession = mutableState.value.selectedSession ?: return@launch
          if (
            !wearTranscriptRequestIsCurrent(session, currentSession, transcript.phoneNodeId) ||
            !historyLoadTracker.isCurrent(loadToken)
          ) {
            return@launch
          }
          val liveStream = historyLoadTracker.finish(loadToken)
          val target = state.value.draftTarget
          drafts.value[target]?.attempt?.let { attempt ->
            originalsOfPendingCopies[attempt]?.let { prior ->
              val terminal = transcript.terminalFor(prior.runId)
              if (terminal != null || transcript.activeRunId == prior.runId) confirmOriginalOfCopy(attempt, prior.runId, terminal)
            }
            transcript.terminalFor(attempt.idempotencyKey)?.let { terminal ->
              settleDraft(target, attempt.idempotencyKey, accepted = true, terminal = terminal)
            }
          }
          if (transcript.sessionKey == session.key) {
            app.processScope.launch { WearReplyNotifier(app).reconcileHistory(transcript, session.gatewayRoute) }
          }
          val retiredSend = sendAttemptTracker.reconcileTerminalHistory(transcript)
          val loadedSession =
            currentSession.copy(
              phoneNodeId = transcript.phoneNodeId,
              modelRef =
                if (currentSession.modelRef != session.modelRef) {
                  currentSession.modelRef
                } else {
                  transcript.selectedModelRef ?: session.modelRef
                },
            )
          val catalogScopeChanged = wearModelCatalogScopeChanged(currentSession, loadedSession)
          val pendingEvents =
            finishSequenceSnapshot(
              streamId = transcript.eventStreamId,
              sequence = transcript.eventSequence,
              sourceNodeId = transcript.phoneNodeId,
            )
          loadJob = null
          pendingNotificationSession = null
          mutableState.update {
            it
              .copy(
                loading = false,
                connected = true,
                sending = if (retiredSend) false else it.sending,
                selectedSession = loadedSession,
                selectedModelRef = loadedSession.modelRef,
                models = if (catalogScopeChanged) emptyList() else it.models,
                modelCatalogRefreshFailed = !catalogScopeChanged && it.modelCatalogRefreshFailed,
                modelSearchQuery = if (catalogScopeChanged) null else it.modelSearchQuery,
                modelSearchResults = if (catalogScopeChanged) emptyList() else it.modelSearchResults,
                sessions =
                  it.sessions.map { item ->
                    if (item.key == session.key) {
                      item.copy(modelRef = loadedSession.modelRef)
                    } else {
                      item
                    }
                  },
                messages =
                  observedMessage?.let { message ->
                    mergeObservedMessageIntoSnapshot(transcript.messages, message)
                  } ?: transcript.messages,
                streamText =
                  liveStream?.let { live ->
                    reconcileWearStreamSnapshot(transcript.activeText, live.text, live.complete) ?: live.text
                  } ?: transcript.activeText,
                activeRunId = liveStream?.runId ?: transcript.activeRunId,
              ).reconcileReplyHistory(transcript)
          }
          pendingEvents.forEach(::handleEvent)
          restartAgentPulsePolling()
          if (catalogScopeChanged) loadModels(loadedSession)
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          val currentLoad = historyLoadTracker.isCurrent(loadToken)
          if (currentLoad) {
            historyLoadTracker.cancel()
            loadJob = null
          }
          if (currentLoad && err is WearProxyException && err.code == "phone_changed") {
            reloadForPreferredPhone(WearPhoneChange.Uncertain)
            return@launch
          }
          if (currentLoad && err is WearProxyException && err.code == "gateway_changed") {
            refresh()
            return@launch
          }
          if (currentLoad && mutableState.value.selectedSession?.key == session.key) {
            recordFailure(err, loading = false)
            restartAgentPulsePolling()
          }
        }
      }
  }

  private fun loadSessionSearch(
    query: String,
    offset: Int,
    append: Boolean,
  ) {
    val current = mutableState.value
    if (WearProxyCapability.SessionSearchPagination !in current.proxyCapabilities) return
    val phoneNodeId = current.phoneNodeId ?: return
    if (!current.connected) return
    val routeGeneration = phoneRouteGeneration
    sessionSearchJob?.cancel()
    sessionSearchJob =
      viewModelScope.launch {
        try {
          val result =
            repository.sessions(
              expectedNodeId = phoneNodeId,
              capabilities = current.proxyCapabilities,
              limit = 50,
              offset = offset,
              search = query,
            )
          val displayed = mutableState.value
          if (routeGeneration != phoneRouteGeneration || displayed.phoneNodeId != result.phoneNodeId || displayed.selectedSession?.gatewayRoute != result.gatewayRoute) {
            return@launch
          }
          mutableState.update { state ->
            val results =
              if (append && state.sessionSearchQuery == query) {
                (state.sessionSearchResults + result.sessions).distinctBy(WearSession::key)
              } else {
                result.sessions
              }
            state.copy(
              sessionSearchQuery = query,
              sessionSearchResults = results,
              sessionSearchHasMore = result.hasMore,
              sessionSearchNextOffset = result.nextOffset,
              failure = null,
            )
          }
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          recordFailureForControlRoute(err, phoneNodeId, routeGeneration, loading = false)
        }
      }
  }

  private fun loadModels(
    session: WearSession,
    query: String? = null,
  ) {
    val current = mutableState.value
    val capabilities = current.proxyCapabilities
    if (
      WearProxyCapability.ModelControls !in capabilities ||
      WearProxyCapability.SessionScopedModelCatalog !in capabilities ||
      (query != null && WearProxyCapability.ModelCatalogSearch !in capabilities) ||
      !wearSessionRequestIsCurrent(session, current.selectedSession, session.phoneNodeId)
    ) {
      return
    }
    if (query == null) cancelModelLoad() else modelSearchJob?.cancel()
    val responseRequest = eventSequenceTracker.beginReadOnlyResponseRequest()
    val job =
      viewModelScope.launch {
        try {
          val modelList =
            repository.models(
              expectedNodeId = session.phoneNodeId,
              capabilities = capabilities,
              sessionKey = session.key,
              selectedModelRef = session.modelRef,
              query = query,
            )
          val selectedSession = mutableState.value.selectedSession
          if (!wearSessionRequestIsCurrent(session, selectedSession, modelList.phoneNodeId)) return@launch
          if (
            !eventSequenceTracker.isReadOnlyResponseCurrent(
              responseRequest,
              modelList.eventStreamId,
              modelList.eventSequence,
            )
          ) {
            // Rebuild from a canonical snapshot instead of exposing a catalog from an old cursor.
            loadSessions(modelList.phoneNodeId)
            return@launch
          }
          mutableState.update { state ->
            if (!wearSessionRequestIsCurrent(session, state.selectedSession, modelList.phoneNodeId)) return@update state
            state.copy(
              models = if (query == null) modelList.models else state.models,
              modelCatalogRefreshFailed = modelList.refreshFailed,
              modelSearchQuery = if (query == null) state.modelSearchQuery else query,
              modelSearchResults = if (query == null) state.modelSearchResults else modelList.models,
            )
          }
        } catch (err: Throwable) {
          if (err is CancellationException) throw err
          val selectedSession = mutableState.value.selectedSession
          if (wearSessionRequestIsCurrent(session, selectedSession, session.phoneNodeId)) {
            recordFailure(err)
          }
        }
      }
    if (query == null) modelLoadJob = job else modelSearchJob = job
  }

  private fun handleEvent(event: WearInboundEvent) {
    if (eventSourceTracker.changed(event.sourceNodeId)) {
      beginSequenceResync(event, sourceChanged = true)
      return
    }
    when (eventSequenceTracker.accept(event.streamId, event.sequence)) {
      WearSequenceDecision.GapOrReset -> {
        beginSequenceResync(event, sourceChanged = false)
        return
      }

      WearSequenceDecision.AwaitingSnapshot -> {
        resyncEventBuffer.append(event)
        recoverRosterIfIdle(event.sourceNodeId)
        return
      }

      WearSequenceDecision.Accepted -> {}
    }
    when (event.event) {
      WearEventType.Connection -> {
        handleConnectionEvent(event.payload as? JsonObject)
      }

      WearEventType.Chat -> {
        handleChatEvent(event)
      }

      WearEventType.Resync -> {
        refresh()
      }

      WearEventType.Talk -> {
        val payload = event.payload ?: return
        runCatching { WearRealtimeTalkCodec.decode(payload) }
          .getOrNull()
          ?.let { snapshot ->
            if (!shouldAcceptWearTalkSnapshot(snapshot, talkAttemptId)) return@let
            if (mutableState.value.talkStopping && snapshot.active) return@let
            val failed = snapshot.status == WearRealtimeTalkStatus.ERROR
            val starting = talkStartJob?.isActive == true
            if (starting && (failed || mutableState.value.talkStartFailed)) {
              mutableState.update { it.copy(talkStartFailed = true) }
              return@let
            }
            if (!snapshot.active) {
              disconnectRealtimeTalk()
            }
            mutableState.update {
              it.copy(
                realtimeTalk =
                  when {
                    starting && !snapshot.active -> it.realtimeTalk.startFailure(snapshot.attemptId)
                    starting -> snapshot.copy(conversation = it.realtimeTalk.conversation)
                    failed -> snapshot.copy(statusText = "")
                    else -> snapshot
                  },
                talkBusy = starting && snapshot.active,
                talkStartFailed = starting && !snapshot.active,
                talkStopping = false,
              )
            }
          }
      }
    }
  }

  private fun beginSequenceResync(
    event: WearInboundEvent,
    sourceChanged: Boolean,
  ) {
    // A source switch or sequence gap invalidates the old phone's live state.
    invalidateAgentPulse(clearSnapshot = true)
    // Buffer this boundary event until the selected phone supplies a watermark.
    eventSequenceTracker.requireSnapshot()
    resyncEventBuffer.start(event)
    if (sourceChanged) {
      // Session keys are phone-local identities. Resolve the new phone's catalog
      // before issuing any history, reply, or abort request against that source.
      disconnectRealtimeTalk()
      resetForPhoneRouteChange(event.sourceNodeId)
      loadSessions(event.sourceNodeId)
      return
    }
    mutableState.update {
      it.copy(
        streamText = null,
        activeRunId = null,
        // The cursor invalidates live projection/order, not an accepted completion
        // whose run ID matched the Watch send. Actual context changes clear that fact.
        pendingReply = it.pendingReply?.copy(terminalAwaitingHistory = null),
      )
    }
    val selected = mutableState.value.selectedSession
    if (selected != null) {
      loadHistory(selected)
    } else {
      loadSessions(event.sourceNodeId)
    }
  }

  private fun reloadForPreferredPhone(
    nodeId: String?,
    unansweredTalkStart: String? = null,
  ) = reloadForPreferredPhone(WearPhoneChange(nodeId, unansweredTalkStart))

  private fun reloadForPreferredPhone(change: WearPhoneChange) {
    val (nodeId, unansweredTalkStart, cause) = change
    val current = mutableState.value
    val starting = talkAttemptId.takeIf { talkStartJob?.isActive == true }
    val interrupted = starting ?: current.displayedTalkStartFailure()?.attemptId?.takeIf { it == unansweredTalkStart }
    val recovery =
      if (nodeId == null && interrupted != null && (unansweredTalkStart == null || unansweredTalkStart == interrupted)) {
        val message =
          when (cause) {
            WearPhoneChange.Cause.Availability -> R.string.phone_unavailable
            WearPhoneChange.Cause.Uncertain -> R.string.try_again
            WearPhoneChange.Cause.Timeout -> if (unansweredTalkStart == interrupted) R.string.live_start_timeout else R.string.try_again
            WearPhoneChange.Cause.SendFailure -> R.string.live_connection_failed
          }
        current.realtimeTalk.startFailure(interrupted, app.getString(message))
      } else {
        null
      }
    disconnectRealtimeTalk()
    cancelLoad()
    eventSequenceTracker.requireSnapshot()
    resyncEventBuffer.begin()
    eventSourceTracker.adopt(nodeId)
    resetForPhoneRouteChange(nodeId, recovery)
    loadSessions(nodeId)
  }

  private fun markDisconnectedContext(nodeId: String?) {
    // Repeated phone/session/run IDs do not restore authority to pre-disconnect RPCs.
    phoneRouteGeneration += 1
    sendAttemptTracker.markDisconnected(nodeId)
  }

  private fun resetForPhoneRouteChange(
    nodeId: String?,
    recovery: WearRealtimeTalkSnapshot? = null,
  ) {
    invalidateAgentPulse(clearSnapshot = true)
    markDisconnectedContext(nodeId)
    controlBusyOwner.reset()
    mutableState.update { it.resetForPhoneChange(nodeId, recovery) }
  }

  private fun finishSequenceSnapshot(
    streamId: String?,
    sequence: Long?,
    sourceNodeId: String,
  ): List<WearInboundEvent> {
    eventSourceTracker.adopt(sourceNodeId)
    val pendingEvents =
      resyncEventBuffer.drainAfterSnapshot(streamId, sequence) { inbound ->
        val current = mutableState.value
        val pending = current.pendingReply ?: return@drainAfterSnapshot
        if (inbound.event != WearEventType.Chat || inbound.sourceNodeId != sourceNodeId || current.selectedSession?.phoneNodeId != sourceNodeId) return@drainAfterSnapshot
        val event = parseWearChatEvent(inbound.payload) ?: return@drainAfterSnapshot
        if (event.runId != pending.runId || current.replyCompletion != null) return@drainAfterSnapshot
        // The snapshot owns the visible conversation, but may omit a silent run's completion.
        val terminal = event.terminal(current.selectedSession) ?: return@drainAfterSnapshot
        val retiredSend = sendAttemptTracker.retire(terminal.sessionKey, sourceNodeId, event.runId)
        mutableState.value = current.copy(replyCompletion = terminal, sending = if (retiredSend) false else current.sending)
        settleDraft(current.draftTarget, event.runId, accepted = true, terminal = terminal)
      }
    eventSequenceTracker.adoptSnapshot(streamId, sequence)
    return pendingEvents
  }

  private fun handleConnectionEvent(payload: JsonObject?) {
    cancelLoad()
    val connected = payload.boolean("connected") ?: false
    if (!connected) {
      markDisconnectedContext(mutableState.value.phoneNodeId)
      invalidateAgentPulse(clearSnapshot = true)
      disconnectRealtimeTalk()
    }
    mutableState.update {
      (if (connected) it else it.disconnected()).copy(
        loading = false,
        connected = connected && it.connected,
        failure = wearConversationFailureForConnection(payload),
      )
    }
    if (connected) refresh()
  }

  private fun recoverRosterIfIdle(phoneNodeId: String) {
    if (loadJob?.isActive != true) loadSessions(phoneNodeId)
  }

  private fun handleChatEvent(inbound: WearInboundEvent) {
    val event = parseWearChatEvent(inbound.payload) ?: return
    val snapshot = mutableState.value
    val selected = snapshot.selectedSession
    if (selected == null) {
      // Traffic from the phone can recover a missing roster, but cannot confirm the chat itself.
      if (!snapshot.connected) recoverRosterIfIdle(inbound.sourceNodeId)
      return
    }
    if (event.sessionKey != selected.key || (event.gatewayRoute != null && selected.gatewayRoute != null && event.gatewayRoute != selected.gatewayRoute)) return
    when (event.state) {
      "status" -> {
        val runId = event.runId
        if (runId.isNullOrBlank() || snapshot.hasActiveStream || snapshot.pendingReply != null) return
        historyLoadTracker.observeStream(selected.key, text = null, complete = false, runId = runId)
        mutableState.update { it.copy(activeRunId = runId, replyTerminal = null) }
      }

      "delta" -> {
        if (originalsOfPendingCopies.isNotEmpty()) confirmOriginalOfCopy(drafts.value[snapshot.draftTarget]?.attempt, event.runId)
        mutableState.update { current ->
          val projectedText = event.streamText ?: event.message?.text
          val projectedComplete = event.streamTextComplete || event.message != null || event.replace
          val nextText =
            if (projectedText != null) {
              if (projectedComplete) {
                // Ordered Phone projections replace the live value, including shrink/clear.
                // Prefix preservation belongs only to a history/snapshot race.
                updateWearStreamText(current = null, delta = projectedText, replace = true)
              } else {
                reconcileWearStreamSnapshot(current.streamText, projectedText, liveComplete = false)
              }
            } else {
              updateWearStreamText(current = current.streamText, delta = event.deltaText, replace = event.replace)
            }
          historyLoadTracker.observeStream(
            sessionKey = selected.key,
            text = nextText,
            complete = projectedComplete,
            runId = event.runId,
          )
          val nextRunId = event.runId ?: current.activeRunId
          current.copy(
            loading = false,
            streamText = nextText,
            activeRunId = nextRunId,
            pendingReply = current.pendingReply?.copy(terminalAwaitingHistory = null),
            // Stream activity supersedes conversation status, never the recorded
            // logical completion. History resolves when the live projection is inactive.
            replyTerminal = null,
          )
        }
      }

      "final", "aborted", "error" -> {
        val retiredSend = sendAttemptTracker.retire(selected.key, selected.phoneNodeId, event.runId)
        val transition = reduceWearTerminalChatEvent(mutableState.value, event)
        mutableState.value =
          (if (retiredSend) transition.state.copy(sending = false) else transition.state).reconcileReplyAbort()
        settleDraft(snapshot.draftTarget, event.runId, accepted = true, terminal = transition.observedTerminal)
        if (transition.reloadHistory) {
          loadHistory(selected, observedMessage = transition.observedMessage)
        }
      }

      else -> {
        event.message?.let { message ->
          mutableState.update { it.copy(messages = mergeEventMessage(it.messages, message)) }
          loadHistory(selected, observedMessage = message)
        }
      }
    }
  }

  private fun cancelLoad() {
    historyLoadTracker.cancel()
    loadJob?.cancel()
    loadJob = null
  }

  private fun cancelModelLoad() {
    modelLoadJob?.cancel()
    modelLoadJob = null
    modelSearchJob?.cancel()
    modelSearchJob = null
    eventSequenceTracker.invalidateResponseRequests()
  }

  private fun restartAgentPulsePolling() {
    invalidateAgentPulse(clearSnapshot = false)
    val initialState = mutableState.value
    if (!shouldPollAgentPulse(initialState, agentPulseVisible)) {
      mutableState.update {
        it.copy(
          agentPulse = null,
          agentPulseLoading = false,
          agentPulseFailure = null,
        )
      }
      return
    }
    val phoneNodeId = initialState.phoneNodeId ?: return
    val activeAgentId = initialState.activeAgentId
    val selectedSessionKey = initialState.selectedSession?.key
    val routeGeneration = phoneRouteGeneration
    val requestGeneration = agentPulseRequestGeneration

    fun isCurrent(state: WearUiState = mutableState.value): Boolean =
      wearAgentPulseRouteIsCurrent(
        requestedPhoneNodeId = phoneNodeId,
        requestedAgentId = activeAgentId,
        requestedSessionKey = selectedSessionKey,
        requestedRouteGeneration = routeGeneration,
        currentRouteGeneration = phoneRouteGeneration,
        requestedGeneration = requestGeneration,
        currentGeneration = agentPulseRequestGeneration,
        pulseVisible = agentPulseVisible,
        state = state,
      )
    agentPulsePollJob =
      viewModelScope.launch {
        var showForcedLoading = true
        try {
          while (isCurrent()) {
            mutableState.update { state ->
              if (!isCurrent(state)) return@update state
              state.copy(
                agentPulseLoading = showForcedLoading || state.agentPulse == null,
                agentPulseFailure = null,
              )
            }
            try {
              val responseRequest = eventSequenceTracker.beginReadOnlyResponseRequest()
              val pulse =
                repository.agentPulse(
                  expectedNodeId = phoneNodeId,
                  capabilities = initialState.proxyCapabilities,
                  selectedSessionKey = selectedSessionKey,
                )
              if (
                pulse.phoneNodeId != phoneNodeId ||
                !isCurrent()
              ) {
                return@launch
              }
              if (
                !eventSequenceTracker.isReadOnlyResponseCurrent(
                  responseRequest,
                  pulse.eventStreamId,
                  pulse.eventSequence,
                )
              ) {
                // Rebuild from a canonical snapshot instead of exposing an old Phone cursor.
                loadSessions(pulse.phoneNodeId)
                return@launch
              }
              mutableState.update { state ->
                if (!isCurrent(state)) return@update state
                state.copy(
                  agentPulse = pulse,
                  agentPulseLoading = false,
                  agentPulseFailure = null,
                )
              }
            } catch (err: Throwable) {
              if (err is CancellationException) throw err
              if (
                err is WearProxyException &&
                err.code == "phone_changed" &&
                requestGeneration == agentPulseRequestGeneration
              ) {
                reloadForPreferredPhone(WearPhoneChange.Uncertain)
                return@launch
              }
              mutableState.update { state ->
                if (!isCurrent(state)) return@update state
                state.copy(
                  agentPulse = if (err.isConnectivityFailure()) null else state.agentPulse,
                  agentPulseLoading = false,
                  agentPulseFailure = err.toWearConversationFailure(),
                )
              }
            }
            showForcedLoading = false
            delay(AGENT_PULSE_POLL_INTERVAL_MS)
          }
        } finally {
          if (agentPulsePollJob === coroutineContext[Job]) agentPulsePollJob = null
        }
      }
  }

  private fun invalidateAgentPulse(clearSnapshot: Boolean) {
    agentPulseRequestGeneration += 1
    agentPulsePollJob?.cancel()
    agentPulsePollJob = null
    mutableState.update {
      it.copy(
        agentPulse = if (clearSnapshot) null else it.agentPulse,
        agentPulseLoading = false,
        agentPulseFailure = null,
      )
    }
  }

  private fun reloadHistoryIfSelected(
    session: WearSession,
    routeGeneration: Long,
    observedMessage: WearChatMessage? = null,
  ) {
    val current = mutableState.value
    if (!isCurrentSessionAction(session, routeGeneration, current)) return
    val selected = current.selectedSession ?: return
    loadHistory(selected, observedMessage)
  }

  private fun isCurrentSessionAction(
    session: WearSession,
    routeGeneration: Long,
    state: WearUiState = mutableState.value,
  ): Boolean =
    wearSessionActionIsCurrent(
      requestedSession = session,
      currentState = state,
      requestedRouteGeneration = routeGeneration,
      currentRouteGeneration = phoneRouteGeneration,
    )

  private fun isCurrentControlRoute(
    phoneNodeId: String,
    routeGeneration: Long,
    state: WearUiState = mutableState.value,
  ): Boolean =
    wearControlRouteIsCurrent(
      requestedPhoneNodeId = phoneNodeId,
      currentState = state,
      requestedRouteGeneration = routeGeneration,
      currentRouteGeneration = phoneRouteGeneration,
    )

  private fun launchControlAction(
    phoneNodeId: String,
    routeGeneration: Long,
    endLoadingOnFailure: Boolean = false,
    action: suspend () -> Unit,
  ) {
    val owner = controlBusyOwner.claim() ?: return
    while (true) {
      val state = mutableState.value
      if (state.controlBusy || !isCurrentControlRoute(phoneNodeId, routeGeneration, state)) {
        controlBusyOwner.release(owner)
        return
      }
      if (mutableState.compareAndSet(state, state.copy(controlBusy = true, failure = null))) break
    }
    viewModelScope.launch {
      try {
        if (isCurrentControlRoute(phoneNodeId, routeGeneration)) action()
      } catch (err: Throwable) {
        if (err is CancellationException) throw err
        recordFailureForControlRoute(
          err,
          phoneNodeId,
          routeGeneration,
          loading = !endLoadingOnFailure && mutableState.value.loading,
        )
      } finally {
        if (controlBusyOwner.release(owner)) {
          mutableState.update { it.copy(controlBusy = false) }
        }
      }
    }
  }

  private fun recordFailure(
    error: Throwable,
    loading: Boolean = mutableState.value.loading,
  ) {
    val disconnected = error.isConnectivityFailure()
    if (disconnected) {
      markDisconnectedContext(mutableState.value.phoneNodeId)
      invalidateAgentPulse(clearSnapshot = true)
      disconnectRealtimeTalk()
    }
    mutableState.update {
      (if (disconnected) it.disconnected() else it).copy(
        loading = loading,
        failure = error.toWearConversationFailure(),
      )
    }
  }

  private fun recordFailureForSession(
    error: Throwable,
    session: WearSession,
    routeGeneration: Long,
  ) {
    val current = mutableState.value
    if (routeGeneration != phoneRouteGeneration || current.phoneNodeId != session.phoneNodeId) return
    if (error.isConnectivityFailure() || isCurrentSessionAction(session, routeGeneration, current)) {
      recordFailure(error)
    }
  }

  private fun recordFailureForControlRoute(
    error: Throwable,
    phoneNodeId: String,
    routeGeneration: Long,
    loading: Boolean = mutableState.value.loading,
  ) {
    if (!isCurrentControlRoute(phoneNodeId, routeGeneration)) return
    recordFailure(error, loading)
  }

  override fun onCleared() {
    sendAttemptTracker.reset()
    cancelModelLoad()
    agentPulseVisible = false
    agentPulseRequestGeneration += 1
    agentPulsePollJob?.cancel()
    agentPulsePollJob = null
    talkStartJob?.cancel()
    realtimeTalkClient.shutdown()
  }
}

private const val AGENT_PULSE_POLL_INTERVAL_MS = 15_000L

internal fun shouldPollAgentPulse(
  state: WearUiState,
  pulseVisible: Boolean,
): Boolean =
  pulseVisible &&
    state.connected &&
    !state.phoneNodeId.isNullOrBlank() &&
    WearProxyCapability.AgentPulse in state.proxyCapabilities

internal fun wearAgentPulseRouteIsCurrent(
  requestedPhoneNodeId: String,
  requestedAgentId: String?,
  requestedSessionKey: String?,
  requestedRouteGeneration: Long,
  currentRouteGeneration: Long,
  requestedGeneration: Long,
  currentGeneration: Long,
  pulseVisible: Boolean,
  state: WearUiState,
): Boolean =
  requestedRouteGeneration == currentRouteGeneration &&
    requestedGeneration == currentGeneration &&
    shouldPollAgentPulse(state, pulseVisible) &&
    state.phoneNodeId == requestedPhoneNodeId &&
    state.activeAgentId == requestedAgentId &&
    state.selectedSession?.key == requestedSessionKey

internal fun coherentWearActiveSessionKey(
  statusAgentId: String?,
  statusSessionKey: String?,
  sessionListAgentId: String?,
): String? {
  // A phone-side agent switch can land between status and sessions.list. The
  // later list owns session selection; never attach its agent to a stale key.
  return statusSessionKey.takeIf { sessionListAgentId == null || sessionListAgentId == statusAgentId }
}

internal fun wearSelectedModelRef(
  selectedSessionKey: String?,
  activeSessionKey: String?,
  selectedModelRef: String?,
): String? = selectedModelRef.takeIf { selectedSessionKey != null && selectedSessionKey == activeSessionKey }

internal fun wearModelCatalogScopeChanged(
  requestedSession: WearSession,
  loadedSession: WearSession,
): Boolean =
  loadedSession.phoneNodeId != requestedSession.phoneNodeId ||
    loadedSession.modelRef != requestedSession.modelRef

internal fun wearSessionRequestIsCurrent(
  requestedSession: WearSession,
  currentSession: WearSession?,
  responsePhoneNodeId: String,
): Boolean =
  wearTranscriptRequestIsCurrent(requestedSession, currentSession, responsePhoneNodeId) &&
    currentSession?.modelRef == requestedSession.modelRef

internal fun wearTranscriptRequestIsCurrent(
  requestedSession: WearSession,
  currentSession: WearSession?,
  responsePhoneNodeId: String,
): Boolean =
  currentSession?.key == requestedSession.key &&
    currentSession.phoneNodeId == requestedSession.phoneNodeId &&
    currentSession.gatewayRoute == requestedSession.gatewayRoute &&
    responsePhoneNodeId == requestedSession.phoneNodeId

internal fun wearSessionActionIsCurrent(
  requestedSession: WearSession,
  currentState: WearUiState,
  requestedRouteGeneration: Long,
  currentRouteGeneration: Long,
): Boolean =
  requestedRouteGeneration == currentRouteGeneration &&
    currentState.phoneNodeId == requestedSession.phoneNodeId &&
    wearTranscriptRequestIsCurrent(
      requestedSession,
      currentState.selectedSession,
      requestedSession.phoneNodeId,
    )

internal fun wearControlRouteIsCurrent(
  requestedPhoneNodeId: String,
  currentState: WearUiState,
  requestedRouteGeneration: Long,
  currentRouteGeneration: Long,
): Boolean =
  requestedRouteGeneration == currentRouteGeneration &&
    currentState.phoneNodeId == requestedPhoneNodeId

internal class WearControlBusyOwner {
  private var nextOwner = 0L
  private var activeOwner: Long? = null

  fun claim(): Long? {
    if (activeOwner != null) return null
    nextOwner += 1
    return nextOwner.also { owner -> activeOwner = owner }
  }

  fun release(owner: Long): Boolean {
    if (activeOwner != owner) return false
    activeOwner = null
    return true
  }

  fun reset() {
    activeOwner = null
  }
}

internal fun applyWearGatewayControlStatus(
  state: WearUiState,
  status: WearProxyStatus,
  enabled: Boolean,
): WearUiState =
  (if (enabled && status.connected) state else state.disconnected()).copy(
    failure = status.failure,
    phoneNodeId = status.phoneNodeId,
    gatewayRoute = status.gatewayRoute,
    activeAgentId = status.activeAgentId ?: state.activeAgentId,
    selectedModelRef =
      wearSelectedModelRef(
        state.selectedSession?.key,
        status.activeSessionKey,
        status.selectedModelRef ?: state.selectedModelRef,
      ),
    proxyCapabilities = status.capabilities,
  )

internal fun wearSnapshotSourcesMatch(
  firstPhoneNodeId: String,
  firstStreamId: String?,
  secondPhoneNodeId: String,
  secondStreamId: String?,
): Boolean = firstPhoneNodeId == secondPhoneNodeId && firstStreamId == secondStreamId

internal fun mergeEventMessage(
  messages: List<WearChatMessage>,
  message: WearChatMessage,
): List<WearChatMessage> {
  val matchIndex =
    messages.indexOfFirst { existing ->
      when {
        message.id != null -> {
          existing.id == message.id
        }

        message.timestamp != null -> {
          existing.id == null &&
            existing.timestamp == message.timestamp &&
            existing.role == message.role
        }

        else -> {
          false
        }
      }
    }
  val merged =
    if (matchIndex >= 0) {
      messages.toMutableList().also { it[matchIndex] = message }
    } else {
      messages + message
    }
  return merged.takeLast(MAX_TRANSCRIPT_MESSAGES)
}

internal fun mergeObservedMessageIntoSnapshot(
  messages: List<WearChatMessage>,
  message: WearChatMessage,
): List<WearChatMessage> {
  if (message.id != null && messages.any { it.id == message.id }) return messages.takeLast(MAX_TRANSCRIPT_MESSAGES)
  val canonicalTail = messages.lastOrNull()
  if (
    message.id == null &&
    canonicalTail != null &&
    canonicalTail.role == message.role &&
    canonicalTail.text == message.text &&
    (message.timestamp == null || canonicalTail.timestamp == message.timestamp)
  ) {
    // History is authoritative after a final event. A matching tail may have
    // gained an ID that the event lacked; appending it would duplicate the reply.
    return messages.takeLast(MAX_TRANSCRIPT_MESSAGES)
  }
  return mergeEventMessage(messages, message)
}

internal fun updateWearStreamText(
  current: String?,
  delta: String?,
  replace: Boolean,
): String? {
  val next = if (replace) delta else current.orEmpty() + delta.orEmpty()
  if (next.isNullOrEmpty()) return next
  val codePointCount = next.codePointCount(0, next.length)
  if (codePointCount <= MAX_STREAM_CODE_POINTS) return next
  val start = next.offsetByCodePoints(0, codePointCount - MAX_STREAM_CODE_POINTS)
  return next.substring(start)
}

internal data class WearLiveStreamSnapshot(
  val text: String?,
  val complete: Boolean,
  val runId: String?,
)

internal fun reconcileWearStreamSnapshot(
  snapshot: String?,
  live: String?,
  liveComplete: Boolean,
): String? {
  if (live.isNullOrEmpty()) return snapshot
  if (snapshot.isNullOrEmpty()) return live
  val merged =
    when {
      snapshot.startsWith(live) -> {
        snapshot
      }

      liveComplete -> {
        live
      }

      else -> {
        val maxOverlap = minOf(snapshot.length, live.length)
        val overlap =
          (maxOverlap downTo 1).firstOrNull { count ->
            snapshot.hasCodePointBoundary(snapshot.length - count) &&
              live.hasCodePointBoundary(count) &&
              snapshot.endsWith(live.take(count))
          } ?: 0
        snapshot + live.drop(overlap)
      }
    }
  return updateWearStreamText(current = null, delta = merged, replace = true)
}

private fun String.hasCodePointBoundary(index: Int): Boolean = index <= 0 || index >= length || !(this[index - 1].isHighSurrogate() && this[index].isLowSurrogate())

internal class WearHistoryLoadTracker {
  private var generation = 0L
  private var sessionKey: String? = null
  private var liveStream: WearLiveStreamSnapshot? = null

  fun start(sessionKey: String): Long {
    cancel()
    this.sessionKey = sessionKey
    return generation
  }

  fun cancel() {
    generation += 1
    sessionKey = null
    liveStream = null
  }

  fun observeStream(
    sessionKey: String,
    text: String?,
    complete: Boolean,
    runId: String?,
  ) {
    if (this.sessionKey == sessionKey) {
      liveStream = WearLiveStreamSnapshot(text = text, complete = complete, runId = runId)
    }
  }

  fun isCurrent(token: Long): Boolean = token == generation && sessionKey != null

  fun finish(
    token: Long,
  ): WearLiveStreamSnapshot? {
    if (!isCurrent(token)) return null
    val result = liveStream
    sessionKey = null
    liveStream = null
    return result
  }
}

internal fun Throwable.toWearConversationFailure(): WearConversationFailure {
  if (this !is WearProxyException) return WearConversationFailure.INTERNAL_ERROR
  return when (code) {
    "phone_unavailable", "unavailable", "timeout" -> if (phoneRouteRetained) WearConversationFailure.INTERNAL_ERROR else WearConversationFailure.PHONE_UNAVAILABLE
    "phone_ambiguous" -> WearConversationFailure.PHONE_AMBIGUOUS
    "unsupported_peer" -> WearConversationFailure.INCOMPATIBLE
    "not_found", "selection_not_found" -> WearConversationFailure.NOT_FOUND
    "action_rejected", "rejected", "talk_phone_active", "talk_provider_missing", "talk_start_timeout" -> WearConversationFailure.ACTION_REJECTED
    "gateway_changed" -> WearConversationFailure.NOT_FOUND
    "gateway_offline" -> WearConversationFailure.GATEWAY_OFFLINE
    else -> WearConversationFailure.INTERNAL_ERROR
  }
}

internal fun wearConversationFailureForConnection(payload: JsonObject?): WearConversationFailure? {
  if (payload.boolean("connected") == true) return null
  val failure = WearConnectionFailure.fromWireValue(payload.string("failure"))
  // Older protocol-v1 phones only sent status text for incompatibility.
  val incompatible =
    failure == WearConnectionFailure.Incompatible ||
      (failure == null && payload.string("status")?.contains("update", ignoreCase = true) == true)
  return if (incompatible) WearConversationFailure.INCOMPATIBLE else WearConversationFailure.GATEWAY_OFFLINE
}

private fun Throwable.isConnectivityFailure(): Boolean = toWearConversationFailure() == WearConversationFailure.PHONE_UNAVAILABLE

private fun Throwable.toWearTalkFailure(): WearConversationFailure {
  val failure = toWearConversationFailure()
  if (this !is WearProxyException || failure != WearConversationFailure.PHONE_UNAVAILABLE) return failure
  return when {
    fromPhone -> WearConversationFailure.INTERNAL_ERROR
    code == "timeout" -> WearConversationFailure.ACTION_REJECTED
    else -> failure
  }
}

private fun Throwable.invalidatesTalkRoute(): Boolean =
  this is WearProxyException &&
    when (code) {
      "gateway_changed", "gateway_offline", "phone_changed", "phone_ambiguous" -> true
      else -> !fromPhone && isConnectivityFailure()
    }

private const val MAX_TRANSCRIPT_MESSAGES = 20
private const val MAX_STREAM_CODE_POINTS = 2_000
