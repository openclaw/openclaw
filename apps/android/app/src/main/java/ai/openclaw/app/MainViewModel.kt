package ai.openclaw.app

import ai.openclaw.app.chat.ChatAccess
import ai.openclaw.app.chat.ChatActiveRunPresentation
import ai.openclaw.app.chat.ChatCommandEntry
import ai.openclaw.app.chat.ChatCompaction
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatConnectorCatalog
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatDeliveryCheck
import ai.openclaw.app.chat.ChatDisconnectedReply
import ai.openclaw.app.chat.ChatDisplayOptions
import ai.openclaw.app.chat.ChatEndPullDestination
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.chat.ChatGoalAction
import ai.openclaw.app.chat.ChatGoalChange
import ai.openclaw.app.chat.ChatHistory
import ai.openclaw.app.chat.ChatHistoryAccess
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatHistoryPart
import ai.openclaw.app.chat.ChatMentionCandidate
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageHit
import ai.openclaw.app.chat.ChatMessageTarget
import ai.openclaw.app.chat.ChatModelFailure
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatPeople
import ai.openclaw.app.chat.ChatPeopleTarget
import ai.openclaw.app.chat.ChatPermissionMode
import ai.openclaw.app.chat.ChatProgressCard
import ai.openclaw.app.chat.ChatPullRequestFeed
import ai.openclaw.app.chat.ChatQuestionDraft
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.chat.ChatReplyTarget
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.ChatSubagent
import ai.openclaw.app.chat.ChatSubagentRoster
import ai.openclaw.app.chat.ChatSuggestion
import ai.openclaw.app.chat.ChatSuggestionResolution
import ai.openclaw.app.chat.ChatSuggestionsState
import ai.openclaw.app.chat.ChatSwarmGroup
import ai.openclaw.app.chat.ChatThinkingLevelSelection
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.ChatWorkspaceStart
import ai.openclaw.app.chat.GatewayDefaultAgentOwner
import ai.openclaw.app.chat.MessageSpeechState
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.chat.SessionBranch
import ai.openclaw.app.chat.SessionDiffSnapshot
import ai.openclaw.app.chat.SessionGroupCatalogSnapshot
import ai.openclaw.app.chat.SessionWakeDeadline
import ai.openclaw.app.chat.SideChat
import ai.openclaw.app.chat.defaultChatThinkingLevelSelection
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.chat.runCatchingCancellable
import ai.openclaw.app.gateway.BrowserProfilesUnavailableException
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayMediaDownload
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewayMediaSink
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxyPrincipal
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewayUpdateAvailableSummary
import ai.openclaw.app.gateway.browserOrigin
import ai.openclaw.app.gateway.copyBytesTo
import ai.openclaw.app.gateway.copyTo
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.systemagent.SystemAgentChatState
import ai.openclaw.app.ui.GatewayConnectPlan
import ai.openclaw.app.ui.GatewayProxyAuthAction
import ai.openclaw.app.ui.GatewaySavedAuthAction
import ai.openclaw.app.ui.LaunchBrowserSignIn
import ai.openclaw.app.ui.SettingsRoute
import ai.openclaw.app.ui.SetupMethodPage
import ai.openclaw.app.ui.chat.AttachmentPreparation
import ai.openclaw.app.ui.chat.AttachmentTooLargeException
import ai.openclaw.app.ui.chat.CHAT_COMPOSER_MAX_ATTACHMENTS
import ai.openclaw.app.ui.chat.ChatAttachmentDescriptor
import ai.openclaw.app.ui.chat.ChatAttachmentExporter
import ai.openclaw.app.ui.chat.ChatAttachmentSource
import ai.openclaw.app.ui.chat.ChatAttachmentUnavailable
import ai.openclaw.app.ui.chat.ChatComposerAttachmentNotice
import ai.openclaw.app.ui.chat.ChatComposerSendRequest
import ai.openclaw.app.ui.chat.ChatComposerSendStartResult
import ai.openclaw.app.ui.chat.ChatComposerStateStore
import ai.openclaw.app.ui.chat.ChatExportSource
import ai.openclaw.app.ui.chat.ChatReplyDrafts
import ai.openclaw.app.ui.chat.ChatTaskProgressVisibility
import ai.openclaw.app.ui.chat.PendingAttachment
import ai.openclaw.app.ui.chat.chatComposerOwnerFromCheckpointValues
import ai.openclaw.app.ui.chat.chatComposerTextDraftsFromSnapshot
import ai.openclaw.app.ui.chat.matchesSession
import ai.openclaw.app.ui.chat.mergeSharedChatText
import ai.openclaw.app.ui.chat.sharedAttachmentSource
import ai.openclaw.app.ui.chat.shouldMigrateComposerDraft
import ai.openclaw.app.ui.chat.toCheckpointValues
import ai.openclaw.app.ui.chat.toOutgoingAttachment
import ai.openclaw.app.ui.gatewayProxyAccountLockedMessage
import ai.openclaw.app.ui.savedGatewayAddress
import ai.openclaw.app.voice.AndroidAudioInputSession
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.TalkChime
import ai.openclaw.app.voice.TalkFailureNotice
import ai.openclaw.app.voice.TalkPresentation
import ai.openclaw.app.voice.VoiceWakePreferences
import ai.openclaw.app.voice.VoiceWakeWordsSave
import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Process
import android.util.Base64
import android.widget.Toast
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import okhttp3.HttpUrl
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

enum class ChatDraftPlacement {
  AfterExisting,
}

internal data class ChatDraft(
  val text: String,
  val placement: ChatDraftPlacement,
  val owner: ChatComposerOwner? = null,
)

internal fun claimChatDraftForOwner(
  draft: ChatDraft,
  owner: ChatComposerOwner,
  mainSessionKey: String,
): ChatDraft? {
  val capturedOwner = draft.owner ?: return draft
  if (capturedOwner == owner) return draft
  if (!shouldMigrateComposerDraft(capturedOwner, owner, mainSessionKey)) return null
  return draft.copy(owner = owner)
}

internal data class PendingAssistantAutoSend(
  val prompt: String,
  val owner: ChatComposerOwner,
  val id: String = UUID.randomUUID().toString(),
)

private data class AssistantAutoSendOperation(
  var owner: ChatComposerOwner,
  val pendingId: String,
  val composerSendId: String,
)

internal fun clearCompletedAssistantAutoSend(
  current: PendingAssistantAutoSend?,
  completedId: String,
): PendingAssistantAutoSend? = current?.takeUnless { it.id == completedId }

internal fun retainRefusedAssistantPrompt(
  prompt: String,
  existing: String,
): String =
  when {
    existing.isBlank() -> prompt
    prompt.isBlank() || existing == prompt -> existing
    else -> "$prompt\n\n$existing"
  }

data class ChatShareDraft(
  val id: Long,
  val text: String?,
  val attachments: List<SharedAttachment>,
  val skipped: List<SkippedAttachment> = emptyList(),
)

internal const val MAX_PENDING_CHAT_SHARES = 16
private const val INITIAL_SHARE_CHECKPOINT = "chat-initial-share-checkpoint"
internal const val INITIAL_SHARE_CHOICE = "chat-initial-share-choice"
internal const val INITIAL_SHARE_PROCESS = "chat-initial-share-process"
private const val CHAT_COMPOSER_DRAFTS_STATE_KEY = "chat-composer-text-drafts"
private const val CHAT_COMPOSER_REPLIES_STATE_KEY = "chat-composer-replies"

/** Bounded process-local queue whose stable head survives Activity recreation with the ViewModel. */
internal class ChatShareDraftQueue(
  private val capacity: Int = MAX_PENDING_CHAT_SHARES,
) {
  private class QueuedDraft(
    val draft: ChatShareDraft,
    var owner: ChatComposerOwner?,
  )

  private val lock = Any()
  private val drafts = ArrayDeque<QueuedDraft>()
  private val headLease = Mutex()
  private val _queued = MutableStateFlow<List<ChatShareDraft>>(emptyList())
  val queued: StateFlow<List<ChatShareDraft>> = _queued.asStateFlow()
  private val _ownerRevision = MutableStateFlow(0L)
  val ownerRevision: StateFlow<Long> = _ownerRevision.asStateFlow()
  private val _awaitingChat = MutableStateFlow<ChatShareDraft?>(null)

  /** Oldest share whose chat the user has not chosen yet. */
  val awaitingChat: StateFlow<ChatShareDraft?> = _awaitingChat.asStateFlow()

  init {
    require(capacity > 0)
  }

  /**
   * A null [owner] keeps the share out of every composer until [assignOwner] names its chat.
   * [laterShares] names shares that arrived after this one but may already be waiting.
   */
  fun enqueue(
    draft: ChatShareDraft,
    owner: ChatComposerOwner?,
    laterShares: Set<Long> = emptySet(),
  ): Boolean =
    synchronized(lock) {
      if (drafts.size >= capacity) return@synchronized false
      val firstLater = drafts.indexOfFirst { it.owner == null && it.draft.id in laterShares }
      drafts.add(if (firstLater < 0) drafts.size else firstLater, QueuedDraft(draft, owner))
      publishQueueLocked()
      true
    }

  /** The first choice wins, so a late callback cannot move a share that already has a chat. */
  fun assignOwner(
    id: Long,
    owner: ChatComposerOwner,
  ): Boolean =
    synchronized(lock) {
      val waiting = drafts.firstOrNull { it.draft.id == id && it.owner == null } ?: return@synchronized false
      waiting.owner = owner
      _ownerRevision.value += 1
      publishQueueLocked()
      true
    }

  fun awaitingChatAmong(ids: Set<Long>): List<ChatShareDraft> = synchronized(lock) { drafts.filter { it.owner == null && it.draft.id in ids }.map { it.draft } }

  fun discardAwaitingChat(id: Long) {
    synchronized(lock) {
      if (drafts.removeAll { it.draft.id == id && it.owner == null }) publishQueueLocked()
    }
  }

  /** Only the active loader may advance the queue; stale effects cannot acknowledge a newer head. */
  fun acknowledgeHead(
    id: Long,
    owner: ChatComposerOwner,
  ): Boolean =
    synchronized(lock) {
      val ownedHead = firstForOwnerLocked(owner)
      if (ownedHead?.draft?.id != id) return@synchronized false
      drafts.remove(ownedHead)
      publishQueueLocked()
      true
    }

  /** Serializes loaders across overlapping Activity instances while rechecking the stable head. */
  suspend fun withHeadLease(
    id: Long,
    owner: ChatComposerOwner,
    block: suspend () -> Unit,
  ): Boolean =
    headLease.withLock {
      synchronized(lock) {
        if (firstForOwnerLocked(owner)?.draft?.id != id) return@withLock false
      }
      block()
      true
    }

  fun migrateOwner(
    from: ChatComposerOwner,
    to: ChatComposerOwner,
  ) {
    if (from == to) return
    synchronized(lock) {
      val ownedDrafts = drafts.filter { it.owner == from }
      ownedDrafts.forEach { it.owner = to }
      if (ownedDrafts.isNotEmpty()) _ownerRevision.value += 1
    }
  }

  fun clear() {
    synchronized(lock) {
      drafts.clear()
      publishQueueLocked()
    }
  }

  suspend fun removeOwners(matches: (ChatComposerOwner) -> Boolean) {
    headLease.withLock {
      synchronized(lock) {
        if (drafts.removeAll { queued -> queued.owner?.let(matches) == true }) publishQueueLocked()
      }
    }
  }

  fun ownerOf(id: Long): ChatComposerOwner? = synchronized(lock) { drafts.firstOrNull { it.draft.id == id }?.owner }

  internal fun size(): Int = synchronized(lock) { drafts.size }

  private fun firstForOwnerLocked(owner: ChatComposerOwner): QueuedDraft? = drafts.firstOrNull { it.owner == owner }

  private fun publishQueueLocked() {
    _queued.value = drafts.map { it.draft }
    _awaitingChat.value = drafts.firstOrNull { it.owner == null }?.draft
  }
}

internal fun shouldStartRuntimeOnForeground(
  foreground: Boolean,
  onboardingCompleted: Boolean,
): Boolean = foreground && onboardingCompleted

internal data class CronRunReturn(
  val jobId: String,
  val run: GatewayCronRunSummary,
  val fromHistory: Boolean,
)

internal class CronEditorDraftMemory {
  private var retained: Pair<String, CronEditorDraftState>? = null

  fun get(jobId: String): CronEditorDraftState? = retained?.takeIf { it.first == jobId }?.second

  fun set(
    jobId: String,
    state: CronEditorDraftState?,
  ) {
    if (state == null) {
      clear(jobId)
    } else {
      retained = jobId to state
    }
  }

  fun clear(jobId: String) {
    if (retained?.first == jobId) retained = null
  }
}

/**
 * UI-facing bridge that exposes NodeRuntime and preference state as Compose-friendly StateFlows.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class MainViewModel internal constructor(
  app: Application,
  private val prefs: SecurePrefs,
  private val savedStateHandle: SavedStateHandle,
  private val resolveShareMimeType: (Uri) -> String? = app.contentResolver::getType,
  shareLaunchCapacity: Int = MAX_PENDING_CHAT_SHARES,
) : AndroidViewModel(app) {
  constructor(
    app: Application,
    savedStateHandle: SavedStateHandle,
  ) : this(
    app = app,
    prefs = (app as NodeApp).prefs,
    savedStateHandle = savedStateHandle,
  )

  private val nodeApp = app as NodeApp
  private val runtimeRef = MutableStateFlow<NodeRuntime?>(null)
  private val gatewayConfigOperationSeq = AtomicLong()
  private val gatewayConfigOperationMutex = Mutex()

  // Multiple MainActivity instances can overlap across sender tasks; the process owns one queue.
  private val chatShareDraftSeq = nodeApp.chatShareDraftSeq
  private val chatShareDraftQueue = nodeApp.chatShareDraftQueue
  private val shareLaunchMutex = Mutex()
  private val shareLaunchSlots = Semaphore(shareLaunchCapacity)
  private val shareLaunchOverflowLock = Any()
  private var pendingShareLaunchOverflowCount = 0

  // One bounded heap-only slot follows the ViewModel across Activity recreation.
  // Detail disposal clears it; process death drops it with the ViewModel.
  internal val cronEditorDraftMemory = CronEditorDraftMemory()
  internal var cronRunReturn: CronRunReturn? = null

  @Volatile private var permissionRequester: PermissionRequester? = null

  @Volatile private var foreground = false

  @Volatile private var runtimeStartupQueued = false
  private val initialIntentGate = MainActivityInitialIntentGate()
  private val restoredInitialShare = savedStateHandle.get<ArrayList<String>>(INITIAL_SHARE_CHECKPOINT)
  private var initialShareDraftId: Long? = null
  private var initialShareAwaitingChatId: Long? = null

  // Shares this Activity received while running. Android replays only the launch intent after process death.
  private val warmShareIds = mutableSetOf<Long>()

  // False while restored shares wait for the replayed launch share, which came first but is parsed again.
  private val launchShareParked = MutableStateFlow(true)

  private val _requestedHomeDestination = MutableStateFlow<HomeDestination?>(null)
  val requestedHomeDestination: StateFlow<HomeDestination?> = _requestedHomeDestination
  private val requestedSettingsRouteState = MutableStateFlow<SettingsRoute?>(null)
  internal val requestedSettingsRoute: StateFlow<SettingsRoute?> get() = requestedSettingsRouteState

  internal class GatewayAdditionRequest(
    val start: SetupMethodPage = SetupMethodPage.Methods,
    val manual: Boolean = false,
  ) {
    val proxySaveFailure = MutableStateFlow<GatewayProxySaveResult?>(null)
  }

  private val gatewayAdditionRequestState = MutableStateFlow<GatewayAdditionRequest?>(null)
  internal val gatewayAdditionRequest: StateFlow<GatewayAdditionRequest?> = gatewayAdditionRequestState

  internal fun openGatewayAddition(
    start: SetupMethodPage = SetupMethodPage.Methods,
    manual: Boolean = false,
  ) {
    gatewayAdditionRequestState.compareAndSet(null, GatewayAdditionRequest(start, manual))
  }

  internal fun dismissGatewayAddition(request: GatewayAdditionRequest) {
    gatewayAdditionRequestState.compareAndSet(request, null)
  }

  private val _startOnboardingAtGatewaySetup = MutableStateFlow(false)
  val startOnboardingAtGatewaySetup: StateFlow<Boolean> = _startOnboardingAtGatewaySetup
  private val chatDraftState = MutableStateFlow<ChatDraft?>(null)
  internal val chatDraft: StateFlow<ChatDraft?> = chatDraftState
  private val chatDraftLock = Any()
  private var attachedComposerRuntime: NodeRuntime? = null
  private var removeChatSessionDeletionListener: (() -> Unit)? = null

  // SavedStateHandle preserves a bounded set of complete owner-scoped drafts through process
  // recreation. Durable admission clears only the accepted snapshot, so later edits survive.
  internal val chatComposerState =
    ChatComposerStateStore(
      initialDrafts = chatComposerTextDraftsFromSnapshot(savedStateHandle[CHAT_COMPOSER_DRAFTS_STATE_KEY]),
      onDraftSnapshotChanged = { snapshot -> savedStateHandle[CHAT_COMPOSER_DRAFTS_STATE_KEY] = snapshot },
      replies = ChatReplyDrafts(savedStateHandle[CHAT_COMPOSER_REPLIES_STATE_KEY]) { savedStateHandle[CHAT_COMPOSER_REPLIES_STATE_KEY] = it },
    )
  private val assistantAutoSendLock = Any()

  init {
    chatComposerState.textDrafts.restoreInitialShareText(restoredInitialShare) { checkpoint ->
      savedStateHandle[INITIAL_SHARE_CHECKPOINT] = checkpoint
    }
    savedStateHandle.get<Bundle>(WAITING_SHARES_STATE_KEY)?.let(::restoreWaitingShares)
    launchShareParked.value = warmShareIds.isEmpty()
    savedStateHandle.setSavedStateProvider(WAITING_SHARES_STATE_KEY) {
      waitingSharesSnapshot(chatShareDraftQueue.awaitingChatAmong(warmShareIds))
    }
    viewModelScope.launch {
      runtimeRef.flatMapLatest { it?.voiceWakeChatPending ?: flowOf(false) }.collect { pending ->
        if (pending) openPendingVoiceWakeChat()
      }
    }
    val recoveredChatComposerSends = chatComposerState.recoveredSends()
    if (recoveredChatComposerSends.isNotEmpty()) {
      // A pending checkpoint is hidden until the durable outbox gives a definitive answer.
      // Database errors leave it parked instead of exposing text that may already be sending.
      viewModelScope.launch {
        val runtime = runCatching { ensureRuntime() }.getOrNull() ?: return@launch
        recoveredChatComposerSends.forEach { pending ->
          val admitted =
            runCatching { runtime.chat.wasOutboxCommandAdmitted(pending.commandId) }.getOrNull() ?: return@forEach
          chatComposerState.resolveRecoveredSend(
            commandId = pending.commandId,
            fallbackOwner = pending.owner,
            admitted = admitted,
          )
        }
      }
    }
  }

  internal val chatShareDrafts: StateFlow<List<ChatShareDraft>> = chatShareDraftQueue.queued
  internal val chatShareDraftOwnerRevision: StateFlow<Long> = chatShareDraftQueue.ownerRevision
  internal val shareAwaitingChat: StateFlow<ChatShareDraft?> =
    combine(chatShareDraftQueue.awaitingChat, launchShareParked) { share, parked -> share.takeIf { parked } }
      .stateIn(viewModelScope, SharingStarted.Eagerly, null)
  private val shareLaunchOverflowRevisionMutable = MutableStateFlow(0L)
  internal val shareLaunchOverflowRevision: StateFlow<Long> = shareLaunchOverflowRevisionMutable.asStateFlow()
  private val pendingAssistantAutoSendMutable = MutableStateFlow<PendingAssistantAutoSend?>(null)
  internal val pendingAssistantAutoSend: StateFlow<PendingAssistantAutoSend?> = pendingAssistantAutoSendMutable
  private val _assistantAutoSendInFlight = MutableStateFlow(false)
  val assistantAutoSendInFlight: StateFlow<Boolean> = _assistantAutoSendInFlight
  private var assistantAutoSendOperation: AssistantAutoSendOperation? = null

  /**
   * Lazily starts NodeRuntime and preserves the current foreground bit across startup.
   */
  private fun ensureRuntime(): NodeRuntime {
    runtimeRef.value?.let { return it }
    val runtime = nodeApp.ensureRuntime()
    runtime.setForeground(foreground)
    attachComposerRuntime(runtime)
    return runtime
  }

  private fun attachComposerRuntime(runtime: NodeRuntime) {
    if (attachedComposerRuntime === runtime) {
      runtimeRef.value = runtime
      return
    }
    removeChatSessionDeletionListener?.invoke()
    attachedComposerRuntime = runtime
    removeChatSessionDeletionListener =
      runtime.addChatSessionDeletionListener { deletion ->
        viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
          deletion.gatewayId?.let { gatewayId ->
            clearChatComposerSession(
              gatewayStableId = gatewayId,
              agentId = deletion.agentId,
              sessionKey = deletion.sessionKey,
              mainSessionKey = deletion.mainSessionKey,
            )
          }
        }
      }
    runtimeRef.value = runtime
  }

  override fun onCleared() {
    gatewayAdditionRequestState.value = null
    removeChatSessionDeletionListener?.invoke()
    removeChatSessionDeletionListener = null
    attachedComposerRuntime = null
    // The queue outlives this ViewModel, and a restored Activity replays its launch intent.
    initialShareAwaitingChatId?.let(chatShareDraftQueue::discardAwaitingChat)
  }

  internal fun claimInitialIntentRouting(): Boolean = initialIntentGate.claim()

  internal fun enterScreenshotFixtureMode(scene: AndroidScreenshotScene) {
    check(BuildConfig.DEBUG) { "Android screenshot fixtures require a debug build" }
    AndroidScreenshotFixture.configure(scene)
    runtimeRef.value?.let { runtime ->
      // The ViewModel survives locale recreation; keep the fixture runtime instead of
      // treating the restored Activity as a second fixture startup.
      check(runtime.mode == NodeRuntimeMode.ScreenshotFixture) {
        "Screenshot fixture mode must be selected before live runtime startup"
      }
      runtime.setForeground(foreground)
      runtime.setVoiceWakeEnabled(scene == AndroidScreenshotScene.VoiceWake)
      _requestedHomeDestination.value = scene.homeDestination
      requestedSettingsRouteState.value = scene.settingsRoute
      return
    }
    prefs.setOnboardingCompleted(true)
    prefs.setAppearanceThemeMode(AppearanceThemeMode.Dark)
    prefs.setAppearanceThemeFamily(AppearanceThemeFamily.Claw)
    prefs.setAppearanceAccentArgb(null)
    prefs.clearGatewayAccent()
    prefs.setDisplayName("Pixel")
    prefs.setSpeakerEnabled(true)
    prefs.setVoiceWakeEnabled(scene == AndroidScreenshotScene.VoiceWake)
    prefs.setVoiceWakeWords(VoiceWakePreferences.defaultTriggerWords)
    val runtime = nodeApp.ensureScreenshotFixtureRuntime()
    runtime.setForeground(foreground)
    attachComposerRuntime(runtime)
    _requestedHomeDestination.value = scene.homeDestination
    requestedSettingsRouteState.value = scene.settingsRoute
  }

  /** Acknowledges the one-shot settings-route request that accompanies a home destination. */
  fun clearRequestedSettingsRoute() {
    requestedSettingsRouteState.value = null
  }

  /**
   * Starts the node runtime off the main thread so fresh installs can render
   * the shell before encrypted prefs, device identity, and gateway setup warm up.
   */
  private fun queueRuntimeStartup() {
    if (runtimeRef.value != null || runtimeStartupQueued) return
    runtimeStartupQueued = true
    viewModelScope.launch(Dispatchers.Default) {
      runCatching { ensureRuntime() }
      runtimeStartupQueued = false
    }
  }

  internal fun resumeNodeServiceForConnection(): () -> Boolean = NodeForegroundService.resume(context = nodeApp, startNow = prefs.onboardingCompleted.value)

  /**
   * Adapts a runtime Flow to a stable ViewModel StateFlow before runtime startup.
   */
  private fun <T> runtimeState(
    initial: T,
    selector: (NodeRuntime) -> Flow<T>,
  ): StateFlow<T> =
    runtimeRef
      .flatMapLatest { runtime -> runtime?.let(selector) ?: flowOf(initial) }
      .stateIn(viewModelScope, SharingStarted.Eagerly, initial)

  val runtimeInitialized: StateFlow<Boolean> =
    runtimeRef
      .map { runtime -> runtime != null }
      .stateIn(viewModelScope, SharingStarted.Eagerly, false)

  val gateways: StateFlow<List<GatewayEndpoint>> = runtimeState(initial = emptyList()) { it.gateways }
  val notificationForwardingEnabled: StateFlow<Boolean> = prefs.notificationForwardingEnabled
  val notificationForwardingMode: StateFlow<NotificationPackageFilterMode> =
    prefs.notificationForwardingMode
  val notificationForwardingPackages: StateFlow<Set<String>> = prefs.notificationForwardingPackages
  val notificationForwardingQuietHoursEnabled: StateFlow<Boolean> =
    prefs.notificationForwardingQuietHoursEnabled
  val notificationForwardingQuietStart: StateFlow<String> = prefs.notificationForwardingQuietStart
  val notificationForwardingQuietEnd: StateFlow<String> = prefs.notificationForwardingQuietEnd
  val notificationForwardingMaxEventsPerMinute: StateFlow<Int> =
    prefs.notificationForwardingMaxEventsPerMinute

  val isConnected: StateFlow<Boolean> = runtimeState(initial = false) { it.gatewayConnectionDisplay.map { display -> display.isConnected } }
  val desktopCommands: Flow<DesktopCommandPresentation> =
    runtimeRef.flatMapLatest { it?.desktopCommands ?: emptyFlow() }

  val gatewayControlPage: StateFlow<GatewayControlPage?> =
    runtimeState(initial = null) { it.gatewayControlPage }
  val gatewayMethods: StateFlow<Set<String>?> = runtimeState(initial = null) { it.gatewayMethods }
  val desktopObserveAvailable: StateFlow<Boolean> =
    runtimeState(initial = false) { it.desktopObserveAvailable }
  val isNodeConnected: StateFlow<Boolean> = runtimeState(initial = false) { it.nodeConnected }
  val nodeCapabilityApproval: StateFlow<GatewayNodeCapabilityApproval> =
    runtimeState(initial = GatewayNodeCapabilityApproval.Loading) { it.nodeCapabilityApproval }
  val nodeApprovalAction: StateFlow<GatewayNodeApprovalActionState> =
    runtimeState(initial = GatewayNodeApprovalActionState()) { it.nodeApprovalAction }
  val gatewayConnectionDisplay: StateFlow<GatewayConnectionDisplay> =
    runtimeState(initial = GatewayConnectionDisplay(false, "Offline", null)) { it.gatewayConnectionDisplay }
  val operatorAdminScopeAvailable: StateFlow<Boolean> = runtimeState(initial = false) { it.operatorAdminScopeAvailable }
  val operatorRoleAllowsAdmin: StateFlow<Boolean?> = runtimeState(initial = null) { it.operatorRoleAllowsAdmin }
  internal val systemAgentChatState: StateFlow<SystemAgentChatState> =
    runtimeState(initial = SystemAgentChatState()) { it.systemAgentChatController.state }
  val serverName: StateFlow<String?> = runtimeState(initial = null) { it.serverName }
  val remoteAddress: StateFlow<String?> = runtimeState(initial = null) { it.remoteAddress }
  val gatewayVersion: StateFlow<String?> = runtimeState(initial = null) { it.gatewayVersion }
  val gatewayUpdateAvailable: StateFlow<GatewayUpdateAvailableSummary?> = runtimeState(initial = null) { it.gatewayUpdateAvailable }
  val modelCatalog: StateFlow<List<GatewayModelSummary>> = runtimeState(initial = emptyList()) { it.modelCatalog }
  val providerModelCatalog: StateFlow<List<GatewayModelSummary>> = runtimeState(initial = emptyList()) { it.providerModelCatalog }
  val providerModelCatalogRefreshing: StateFlow<Boolean> = runtimeState(initial = false) { it.providerModelCatalogRefreshing }
  val providerModelCatalogErrorText: StateFlow<String?> = runtimeState(initial = null) { it.providerModelCatalogErrorText }
  val modelAuthProviders: StateFlow<List<GatewayModelProviderSummary>> = runtimeState(initial = emptyList()) { it.modelAuthProviders }
  val providerSignInMethods: StateFlow<List<GatewayProviderSignInMethod>> = runtimeState(initial = emptyList()) { it.providerSignInMethods }
  val modelFavorites: StateFlow<List<String>> = prefs.modelFavorites
  val modelRecents: StateFlow<List<String>> = prefs.modelRecents
  val hiddenChatPluginResults: StateFlow<List<String>> = prefs.hiddenChatPluginResults
  internal val sessionGroupCatalog: StateFlow<SessionGroupCatalogSnapshot> =
    runtimeState(initial = SessionGroupCatalogSnapshot()) { it.chat.sessionGroupCatalog }
  internal val sessionRosterHasMore: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.sessionRosterHasMore }
  internal val sessionRosterLoadingMore: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.sessionRosterLoadingMore }
  internal val sessionRosterRead: StateFlow<Boolean?> = runtimeState(initial = null) { it.chat.sessionRosterRead }
  internal val sessionRosterLoadFailed: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.sessionRosterLoadFailed }

  internal fun refreshSessionGroups() = ensureRuntime().chat.refreshSessionGroups()

  internal val sessionBrowserRevision: StateFlow<Long> = runtimeState(initial = 0L) { it.chat.sessionBrowserRevision }

  internal val sessionWindowWake: StateFlow<SessionWakeDeadline?> = runtimeState(initial = null) { it.chat.sessionWindowWake }

  internal fun refreshChatSessionsAfterWake(wake: SessionWakeDeadline) = ensureRuntime().chat.refreshSessionsAfterWake(wake)

  internal fun refreshCurrentChatSessionWindow(): Unit = ensureRuntime().chat.refreshSessionsForCurrentWindow()

  internal suspend fun loadMoreChatSessions(): Boolean = ensureRuntime().chat.loadMoreSessions()

  val sessionCustomGroups: StateFlow<List<String>> = prefs.sessionCustomGroups
  val sidebarPages: StateFlow<List<String>> = prefs.sidebarPages
  val sessionCatalogAvailable: StateFlow<Boolean> =
    runtimeState(initial = false) { it.sessionCatalogAvailable }
  internal val personalSessionPinAccess = runtimeState(initial = PersonalSessionPinAccess.Unsupported) { it.personalSessionPinAccess }
  internal val sessionDiffAvailable: StateFlow<Boolean> =
    runtimeState(initial = false) { it.sessionDiffAvailable }
  val sessionCatalogState: StateFlow<SessionCatalogState> =
    runtimeState(initial = SessionCatalogState()) { it.sessionCatalogState }
  val talkSetupReadiness: StateFlow<GatewayTalkSetupReadiness> =
    runtimeState(initial = GatewayTalkSetupReadiness.unverified()) { it.talkSetupReadiness }
  val gatewayDefaultAgentId: StateFlow<String?> = runtimeState(initial = null) { it.gatewayDefaultAgentId }
  internal val gatewayComposerDefaultAgentOwner: StateFlow<GatewayDefaultAgentOwner?> =
    runtimeState(initial = null) { it.chat.composerDefaultAgentOwner }
  val gatewayAgents: StateFlow<List<GatewayAgentSummary>> = runtimeState(initial = emptyList()) { it.gatewayAgents }
  val cronStatus: StateFlow<GatewayCronStatus> = runtimeState(initial = GatewayCronStatus(enabled = false, jobs = 0, nextWakeAtMs = null)) { it.cronStatus }
  val cronJobs: StateFlow<List<GatewayCronJobSummary>> = runtimeState(initial = emptyList()) { it.cronJobs }
  internal val cronJobRevisions: StateFlow<Map<String, Int>> = runtimeState(initial = emptyMap()) { it.cronJobRevisions }
  val cronRefreshing: StateFlow<Boolean> = runtimeState(initial = false) { it.cronRefreshing }
  val cronErrorText: StateFlow<String?> = runtimeState(initial = null) { it.cronErrorText }
  val cronJobDetailState: StateFlow<GatewayCronJobDetailState> = runtimeState(initial = GatewayCronJobDetailState.Idle) { it.cronJobDetailState }
  val cronRunHistoryState: StateFlow<GatewayCronRunHistoryState> = runtimeState(initial = GatewayCronRunHistoryState.Idle) { it.cronRunHistoryState }
  val cronActionState: StateFlow<GatewayCronActionState> = runtimeState(initial = GatewayCronActionState.Idle) { it.cronActionState }
  val pendingCronRunJobIds: StateFlow<Set<String>> = runtimeState(initial = emptySet()) { it.pendingCronRunJobIds }
  internal var usageSelection by mutableStateOf(UsageSelection())
  val agentUsageReportState: StateFlow<UsageReportState> = runtimeState(initial = UsageReportState()) { it.agentUsageReportState }
  val usageReportState: StateFlow<UsageReportState> = runtimeState(initial = UsageReportState()) { it.usageReportState }
  internal val usageState = runtimeState(initial = GatewaySummaryState<GatewayUsageSummary>()) { it.usageState }
  internal val skillsState = runtimeState(initial = GatewaySummaryState<List<GatewaySkillSummary>>()) { it.skillsState }
  val skillsAgentId: StateFlow<String?> = runtimeState(initial = null) { it.skillsAgentId }
  val gatewayHostPlatform: StateFlow<String?> = runtimeState(initial = null) { it.gatewayHostPlatform }
  val pluginsState: StateFlow<GatewayPluginsState> = runtimeState(initial = GatewayPluginsState()) { it.pluginsState }
  val clawHubSkillMethods: StateFlow<Set<String>> = runtimeState(initial = emptySet()) { it.clawHubSkillMethods }
  val skillMutationKeys: StateFlow<Set<String>> = runtimeState(initial = emptySet()) { it.skillMutationKeys }
  val clawHubSkillSearchState: StateFlow<GatewayClawHubSkillSearchState> =
    runtimeState(initial = GatewayClawHubSkillSearchState()) { it.clawHubSkillSearchState }
  val nodesDevicesSummary: StateFlow<GatewayNodesDevicesSummary> =
    runtimeState(initial = GatewayNodesDevicesSummary(nodes = emptyList(), pendingDevices = emptyList(), pairedDevices = emptyList())) { it.nodesDevicesSummary }
  val nodesDevicesRefreshing: StateFlow<Boolean> = runtimeState(initial = false) { it.nodesDevicesRefreshing }
  val nodesDevicesErrorText: StateFlow<String?> = runtimeState(initial = null) { it.nodesDevicesErrorText }
  val confirmedDevicePairing: StateFlow<GatewayDevicePairingMutation?> = runtimeState(initial = null) { it.confirmedDevicePairing }
  val devicePairingCapabilities: StateFlow<GatewayDevicePairingCapabilities> =
    runtimeState(initial = GatewayDevicePairingCapabilities()) { it.devicePairingCapabilities }
  val operatorScopes: StateFlow<List<String>> = runtimeState(initial = emptyList()) { it.operatorScopes }
  val devicePairingMutation: StateFlow<GatewayDevicePairingMutation?> =
    runtimeState(initial = null) { it.devicePairingMutation }
  internal val channelsState = runtimeState(initial = GatewaySummaryState<GatewayChannelsSummary>()) { it.channelsState }
  internal val healthLogsState = runtimeState(initial = GatewaySummaryState<GatewayHealthLogsSummary>()) { it.healthLogsState }
  val pendingGatewayTrust: StateFlow<NodeRuntime.GatewayTrustPrompt?> = runtimeState(initial = null) { it.pendingGatewayTrust }
  val gatewayMediaBasePath: StateFlow<String?> = runtimeState(initial = null) { it.gatewayMediaBasePath }
  val gatewayAllowsEmbedScripts: StateFlow<Boolean> = runtimeState(initial = false) { it.gatewayAllowsEmbedScripts }
  val mainSessionKey: StateFlow<String> = runtimeState(initial = "main") { it.mainSessionKey }

  val instanceId: StateFlow<String> = prefs.instanceId
  val displayName: StateFlow<String> = prefs.displayName
  val cameraEnabled: StateFlow<Boolean> = prefs.cameraEnabled
  val locationMode: StateFlow<LocationMode> = prefs.locationMode
  val locationPreciseEnabled: StateFlow<Boolean> = prefs.locationPreciseEnabled
  val preventSleep: StateFlow<Boolean> = prefs.preventSleep
  val manualHost: StateFlow<String> = prefs.manualHost
  val manualPort: StateFlow<Int> = prefs.manualPort
  val manualTls: StateFlow<Boolean> = prefs.manualTls
  internal val gatewayConnectionHandoff: StateFlow<GatewayConnectionHandoff> =
    runtimeState(initial = GatewayConnectionHandoff()) { it.gatewayConnectionHandoff }
  val pairedGateways: StateFlow<List<GatewayRegistryEntry>> = prefs.gatewayRegistry.entries
  val activeGatewayStableId: StateFlow<String?> = prefs.gatewayRegistry.activeStableId
  private val talkSetupCheckMutable = MutableStateFlow<TalkSetupCheck?>(null)
  internal val talkSetupCheck: StateFlow<TalkSetupCheck?> = talkSetupCheckMutable
  val connectedGatewayStableIds: StateFlow<List<String>> = prefs.gatewayRegistry.connectedStableIds

  init {
    viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
      activeGatewayStableId.drop(1).collect { talkSetupCheckMutable.value = null }
    }
  }

  val onboardingCompleted: StateFlow<Boolean> = prefs.onboardingCompleted
  val installedAppsSharingEnabled: StateFlow<Boolean> = prefs.installedAppsSharingEnabled
  val accessibilityControlEnabled: StateFlow<Boolean> = prefs.accessibilityControlEnabled

  internal fun talkChimeEnabled(cue: TalkChime): StateFlow<Boolean> = prefs.talkChimeEnabled(cue)

  internal fun setTalkChimeEnabled(
    cue: TalkChime,
    enabled: Boolean,
  ) = prefs.setTalkChimeEnabled(cue, enabled)

  val speakerEnabled: StateFlow<Boolean> = prefs.speakerEnabled
  val preferredAudioInputDevice: StateFlow<String?> = prefs.preferredAudioInputDevice
  val voiceWakeEnabled: StateFlow<Boolean> = prefs.voiceWakeEnabled
  val voiceWakeWords: StateFlow<List<String>> = prefs.voiceWakeWords
  val voiceWakeAvailable: StateFlow<Boolean> = runtimeState(initial = false) { it.voiceWakeAvailable }
  val voiceWakeIsListening: StateFlow<Boolean> = runtimeState(initial = false) { it.voiceWakeIsListening }
  val voiceWakeStatusText: StateFlow<String> = runtimeState(initial = "Off") { it.voiceWakeStatusText }
  val voiceWakeLastTriggeredCommand: StateFlow<String?> =
    runtimeState(initial = null) { it.voiceWakeLastTriggeredCommand }
  internal val voiceWakeWordsSave: StateFlow<VoiceWakeWordsSave?> = runtimeState(initial = null) { it.voiceWakeWordsSave }
  val appearanceTextScale: StateFlow<AppearanceTextScale> = prefs.appearanceTextScale
  val appearanceThemeMode: StateFlow<AppearanceThemeMode> = prefs.appearanceThemeMode
  val appearanceThemeFamily: StateFlow<AppearanceThemeFamily> = prefs.appearanceThemeFamily
  val appearanceAccentArgb: StateFlow<Long?> = prefs.appearanceAccentArgb
  val gatewayAccentArgb: StateFlow<Long?> = prefs.gatewayAccentArgb
  internal val appearanceSync: StateFlow<AppearanceSyncState> =
    combine(prefs.appearanceSyncRecord, prefs.gatewayRegistry.activeStableId, isConnected, ::appearanceSyncState)
      .stateIn(viewModelScope, SharingStarted.Eagerly, AppearanceSyncState())
  val voiceCaptureMode: StateFlow<VoiceCaptureMode> = runtimeState(initial = VoiceCaptureMode.Off) { it.voiceCaptureMode }
  val activeAudioInputDevicePreference: StateFlow<String?> =
    runtimeState(initial = null) { it.activeAudioInputDevicePreference }
  val micEnabled: StateFlow<Boolean> = runtimeState(initial = false) { it.micEnabled }

  val micCooldown: StateFlow<Boolean> = runtimeState(initial = false) { it.micCooldown }
  val micIsListening: StateFlow<Boolean> = runtimeState(initial = false) { it.micIsListening }
  val talkModeEnabled: StateFlow<Boolean> = runtimeState(initial = false) { it.talkModeEnabled }
  val talkMicrophoneMuted: StateFlow<Boolean> = runtimeState(initial = false) { it.talkMicrophoneMuted }
  val talkModeListening: StateFlow<Boolean> = runtimeState(initial = false) { it.talkModeListening }
  val talkModeSpeaking: StateFlow<Boolean> = runtimeState(initial = false) { it.talkModeSpeaking }
  val talkAwaitingAgent: StateFlow<Boolean> = runtimeState(initial = false) { it.talkAwaitingAgent }
  val talkModeStatusText: StateFlow<String> = runtimeState(initial = "Off") { it.talkModeStatusText }
  internal val talkPresentation: StateFlow<TalkPresentation> = runtimeState(initial = TalkPresentation()) { it.talkPresentation }
  internal val talkFailureNotice: StateFlow<TalkFailureNotice?> = runtimeState(initial = null) { it.talkFailureNotice }

  val chatSessionKey: StateFlow<String> = runtimeState(initial = "main") { it.chat.sessionKey }
  internal val chatPermissionSettingsAvailable: StateFlow<Boolean> = runtimeState(initial = false) { it.chatPermissionSettingsAvailable }
  internal val chatSelectionGeneration: StateFlow<Long> = runtimeState(initial = 0L) { it.chat.selectionGeneration }
  internal val gatewayCatalogRevision: StateFlow<Long> = runtimeState(initial = 0L) { it.gatewayCatalogRevision }

  internal fun prepareFullMessageRead(
    owner: ChatComposerOwner,
    selectionGeneration: Long,
    catalogRevision: Long,
    message: ChatMessage,
  ) = runtimeRef.value?.chat?.prepareFullMessageRead(owner, selectionGeneration, catalogRevision, message)

  val chatSessionOwnerAgentId: StateFlow<String?> = runtimeState(initial = null) { it.chat.sessionOwnerAgentId }
  val chatMessages: StateFlow<List<ChatMessage>> = runtimeState(initial = emptyList()) { it.chat.messages }
  internal val chatSideAnswers: StateFlow<Map<String, String>> = runtimeState(initial = emptyMap()) { it.chat.sideAnswers }
  internal val chatMessageReactions: StateFlow<Map<String, List<ChatReactionSummary>>> = runtimeState(initial = emptyMap()) { it.chat.messageReactions }
  internal val chatCanReact: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.canReact }
  internal val chatReactionViewerId: StateFlow<String?> = runtimeState(initial = null) { it.chat.reactionViewerId }

  /** The person reading. Unlike [chatReactionViewerId], it stays known while disconnected. */
  internal val chatReaderId: StateFlow<String?> =
    combine(chatReactionViewerId, activeGatewayStableId) { live, gateway -> live ?: gateway?.let(prefs::loadGatewayProfileId) }
      .stateIn(viewModelScope, SharingStarted.Eagerly, activeGatewayStableId.value?.let(prefs::loadGatewayProfileId))

  internal val chatPeople: StateFlow<ChatPeople> = runtimeState(initial = ChatPeople()) { it.chatPeople.state }

  internal val chatPullRequests: StateFlow<ChatPullRequestFeed> = runtimeState(initial = ChatPullRequestFeed()) { it.chatPullRequests.state }
  internal val hiddenChatPullRequests: StateFlow<List<String>> = prefs.hiddenChatPullRequests

  internal fun showChatPullRequests(owner: ChatComposerOwner?) {
    runtimeRef.value?.chatPullRequests?.show(owner)
  }

  internal fun setChatPullRequestHidden(
    id: String,
    hidden: Boolean,
  ) = prefs.setChatPullRequestHidden(id, hidden)

  internal fun showChatPeople(
    target: ChatPeopleTarget?,
    visible: Boolean,
  ) {
    runtimeRef.value?.chatPeople?.show(target, visible)
  }

  internal fun chatPeopleTarget(): ChatPeopleTarget? = runtimeRef.value?.chatPeople?.currentTarget

  internal suspend fun setChatAccess(
    target: ChatPeopleTarget,
    personId: String,
    access: ChatAccess,
    invite: Boolean,
  ): Boolean = runtimeRef.value?.chatPeople?.setAccess(target, personId, access, invite) == true

  internal fun setChatTyping(typing: Boolean) {
    runtimeRef.value?.chatPeople?.setTyping(typing)
  }

  val chatHistoryLoading: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.historyLoading }
  internal val chatHistoryAccess: StateFlow<ChatHistoryAccess> = runtimeState(initial = ChatHistoryAccess.Unknown) { it.chat.historyAccess }
  internal val chatMessageTarget: StateFlow<ChatMessageTarget?> = runtimeState(initial = null) { it.chat.messageTarget }
  internal val chatHistoryPaging: StateFlow<ChatHistoryPaging> = runtimeState(initial = ChatHistoryPaging()) { it.chat.historyPaging }

  internal fun loadChatHistoryPage(part: ChatHistoryPart) = ensureRuntime().chat.loadHistoryPage(part)

  internal val chatSessionCreating: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.isCreatingSession }
  val chatError: StateFlow<String?> = runtimeState(initial = null) { it.chat.errorText }
  internal val chatModelFailure: StateFlow<ChatModelFailure?> = runtimeState(initial = null) { it.chat.modelFailure }
  val chatErrorOffersRefresh: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.errorOffersRefresh }
  val chatModelDiscoveryRetrying: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.modelDiscoveryRetrying }
  val chatHealthOk: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.healthOk }
  val chatThinkingLevel: StateFlow<String> = runtimeState(initial = "off") { it.chat.thinkingLevel }
  val chatThinkingLevelSelection: StateFlow<ChatThinkingLevelSelection> =
    runtimeState(initial = defaultChatThinkingLevelSelection) { it.chat.thinkingLevelSelection }
  val chatSelectedModelRef: StateFlow<String?> = runtimeState(initial = null) { it.chat.selectedModelRef }
  val chatDefaultModelRef: StateFlow<String?> = runtimeState(initial = null) { it.chat.defaultModelRef }
  val chatModelCatalog: StateFlow<List<GatewayModelSummary>> = runtimeState(initial = emptyList()) { it.chat.modelCatalog }
  val chatPendingSessionSettingsKeys: StateFlow<Set<String>> =
    runtimeState(initial = emptySet()) { it.chat.pendingSessionSettingsKeys }
  internal val chatStreamingAssistant: StateFlow<ChatController.StreamingAssistant?> = runtimeState(initial = null) { it.chat.streamingAssistant }
  internal val chatRefreshingReplies: StateFlow<List<ChatController.ReplyRefresh>> = runtimeState(initial = emptyList()) { it.chat.refreshingReplies }
  val chatPendingToolCalls: StateFlow<List<ChatPendingToolCall>> = runtimeState(initial = emptyList()) { it.chat.pendingToolCalls }
  internal val chatToolActivities: StateFlow<ChatController.ToolActivitySnapshot> = runtimeState(initial = ChatController.ToolActivitySnapshot()) { it.chat.toolActivities }
  val chatQuestions: StateFlow<List<ChatQuestionPrompt>> = runtimeState(initial = emptyList()) { it.chat.questions }
  val chatProgressCard: StateFlow<ChatProgressCard?> = runtimeState(initial = null) { it.chat.progressCard }
  val chatWorkspaceStarts: StateFlow<Map<String, ChatWorkspaceStart>> = runtimeState(initial = emptyMap()) { it.chat.workspaceStarts }
  private val _dismissedWorkspaceConflicts = MutableStateFlow(emptySet<String>())
  val dismissedWorkspaceConflicts: StateFlow<Set<String>> = _dismissedWorkspaceConflicts
  val chatProgressCardRefreshing: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.progressCardRefreshing }
  val chatSuggestions: StateFlow<ChatSuggestionsState> = runtimeState(initial = ChatSuggestionsState()) { it.chat.suggestions.state }

  val chatGoalChanges: StateFlow<Map<String, ChatGoalChange>> = runtimeState(initial = emptyMap()) { it.chat.goalChanges.bySession }
  internal val chatTaskProgress = ChatTaskProgressVisibility(prefs.chatTaskProgressVisible, prefs::setChatTaskProgressVisible)
  val chatSessions: StateFlow<List<ChatSessionEntry>> = runtimeState(initial = emptyList()) { it.chat.sessions }
  internal val chatSubagents: StateFlow<ChatSubagentRoster?> = runtimeState(initial = null) { it.chat.subagents }
  val chatSwarmGroups: StateFlow<List<ChatSwarmGroup>> = runtimeState(initial = emptyList()) { it.chat.swarmGroups }
  val chatSessionBranches: StateFlow<List<SessionBranch>> = runtimeState(initial = emptyList()) { it.chat.sessionBranches }
  val chatSessionBranchesLoading: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.sessionBranchesLoading }
  val chatSessionBranchSwitching: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.sessionBranchSwitching }
  val pendingRunCount: StateFlow<Int> = runtimeState(initial = 0) { it.chat.pendingRunCount }
  internal val chatSelectedActiveRunPresentation: StateFlow<ChatActiveRunPresentation> =
    runtimeState(initial = ChatActiveRunPresentation()) { it.chat.selectedActiveRunPresentation }
  val chatCommands: StateFlow<List<ChatCommandEntry>> = runtimeState(initial = emptyList<ChatCommandEntry>()) { it.chat.commands }
  val chatOutboxItems: StateFlow<List<ChatOutboxItem>> = runtimeState(initial = emptyList()) { it.chat.outboxItems }
  val chatOutboxPresentationRestored: StateFlow<Boolean> = runtimeState(initial = false) { it.chat.outboxPresentationRestored }
  internal val chatDisconnectedReply: StateFlow<ChatDisconnectedReply?> = runtimeState(initial = null) { it.chat.disconnectedReply }
  internal val chatStoppableUploadIds: StateFlow<Set<String>> = runtimeState(initial = emptySet()) { it.chat.stoppableUploadIds }
  internal val chatAdmittingMessageId: StateFlow<String?> = runtimeState(initial = null) { it.chat.admittingMessageId }
  internal val chatMessageSpeech: StateFlow<MessageSpeechState?> =
    runtimeState(initial = null) { it.messageSpeechState }
  internal val chatDisplayOptions: StateFlow<ChatDisplayOptions> = prefs.chatDisplayOptions
  val chatWrapCodeLines: StateFlow<Boolean> = prefs.chatWrapCodeLines
  val chatEndPullEnabled: StateFlow<Boolean> = prefs.chatEndPullEnabled
  val chatEndPullDestination: StateFlow<ChatEndPullDestination> = prefs.chatEndPullDestination
  internal val chatFollowUpMode: StateFlow<ChatFollowUpMode> = prefs.chatFollowUpMode
  internal val chatVerbosity: StateFlow<ChatVerbosityState> = runtimeState(initial = ChatVerbosityState()) { it.chatSettings.verbosity }
  internal val execApprovalInbox: StateFlow<GatewayExecApprovalInboxState> =
    runtimeState(initial = GatewayExecApprovalInboxState()) { it.execApprovalInbox }

  /**
   * Attaches Activity-owned permission and lifecycle seams after runtime initialization.
   */
  fun attachRuntimeUi(
    owner: LifecycleOwner,
    permissionRequester: PermissionRequester,
  ) {
    val runtime = runtimeRef.value ?: return
    runtime.camera.attachLifecycleOwner(owner)
    runtime.sms.attachPermissionRequester(permissionRequester)
    this.permissionRequester = permissionRequester
  }

  /**
   * Starts runtime on foreground entry only after onboarding has completed.
   */
  fun setForeground(value: Boolean) {
    // The ViewModel survives configuration recreation. Ignore the replacement
    // Activity's duplicate true edge so it cannot restart gateway work.
    if (foreground == value) return
    foreground = value
    if (
      shouldStartRuntimeOnForeground(
        foreground = value,
        onboardingCompleted = prefs.onboardingCompleted.value,
      )
    ) {
      queueRuntimeStartup()
    }
    runtimeRef.value?.setForeground(value)
    if (value) openPendingVoiceWakeChat()
  }

  private fun openPendingVoiceWakeChat() {
    if (foreground && runtimeRef.value?.openVoiceWakeChat() == true) requestHomeDestination(HomeDestination.Chat)
  }

  fun refreshNodePermissionSurface() {
    runtimeRef.value?.refreshNodePermissionSurface()
  }

  fun setDisplayName(value: String): Unit = prefs.setDisplayName(value)

  fun setCameraEnabled(value: Boolean) {
    runtimeRef.value?.setCameraEnabled(value) ?: prefs.setCameraEnabled(value)
  }

  fun setLocationMode(mode: LocationMode) {
    runtimeRef.value?.setLocationMode(mode) ?: prefs.setLocationMode(mode)
  }

  fun setLocationPreciseEnabled(value: Boolean): Unit = prefs.setLocationPreciseEnabled(value)

  fun setPreventSleep(value: Boolean): Unit = prefs.setPreventSleep(value)

  /** Auth replacement retires the old gateway identity, including every retained composer owner. */
  internal suspend fun clearChatComposerGateway(stableId: String) {
    val gateway = stableId.trim()
    if (gateway.isEmpty()) return
    ConversationReplyNotifier(nodeApp).retireGateway(gateway)
    shareLaunchMutex.withLock { clearChatComposerOwners { it.gatewayStableId == gateway } }
  }

  internal suspend fun clearChatComposerSession(
    gatewayStableId: String,
    agentId: String,
    sessionKey: String,
    mainSessionKey: String,
  ) {
    val gateway = gatewayStableId.trim()
    val agent = agentId.trim()
    val key = sessionKey.trim()
    if (gateway.isEmpty() || agent.isEmpty() || key.isEmpty()) return
    clearChatComposerOwners { owner ->
      owner.matchesSession(
        gatewayStableId = gateway,
        agentId = agent,
        sessionKey = key,
        mainSessionKey = mainSessionKey,
      )
    }
  }

  private suspend fun clearChatComposerOwners(matches: (ChatComposerOwner) -> Boolean) {
    chatComposerState.removeMediaOwners(matches)
    chatShareDraftQueue.removeOwners(matches)
    synchronized(assistantAutoSendLock) {
      // Read the live operation id while its start/finally paths are excluded so cleanup retains
      // exactly that gate after removing other state owned by the retired identity.
      chatComposerState.removeOwners(matches, assistantAutoSendOperation?.composerSendId)
    }
    pendingAssistantAutoSendMutable.update { pending ->
      pending?.takeIf { !matches(it.owner) }
    }
    synchronized(chatDraftLock) {
      chatDraftState.value = chatDraftState.value?.takeIf { draft -> draft.owner?.let(matches) != true }
    }
    // Repeat after suspending share cleanup. Any callback that raced the first tombstone is
    // serialized with this final token-and-attachment purge before cleanup returns.
    chatComposerState.removeMediaOwners(matches)
  }

  internal val signedInBrowserOrigins = nodeApp.browserSessions.signedInOrigins

  internal fun usesBrowserLogin(
    stableId: String,
    origin: String?,
  ): Boolean = origin != null && nodeApp.browserSessions.ownsAccountData(origin) && prefs.usesBrowserIdentity(stableId)

  internal fun leavesBrowserLogin(
    endpoint: GatewayEndpoint,
    action: GatewayProxyAuthAction,
  ): Boolean {
    if (action == GatewayProxyAuthAction.Keep && endpoint.tlsEnabled) return false
    val saved = pairedGateways.value.firstOrNull { it.stableId == endpoint.stableId } ?: return false
    return usesBrowserLogin(saved.stableId, saved.browserOrigin())
  }

  internal fun hasGatewayProxyCredentials(stableId: String): Boolean = prefs.hasGatewayProxyCredentials(stableId)

  internal fun gatewayProxyPrincipal(stableId: String): GatewayProxyPrincipal? = prefs.gatewayProxyPrincipal(stableId)

  internal suspend fun saveGatewayProxyCredentials(
    endpoint: GatewayEndpoint,
    credentials: GatewayProxyCredentials?,
  ): GatewayProxySaveResult =
    withContext(Dispatchers.Default) {
      val sequence = gatewayConfigOperationSeq.incrementAndGet()
      gatewayConfigOperationMutex.withLock {
        ensureRuntime().updateGatewayProxyCredentials(endpoint, credentials, clearComposer = ::clearChatComposerGateway) {
          sequence == gatewayConfigOperationSeq.get()
        }
      }
    }

  internal suspend fun signOutBrowserSession(
    target: HttpUrl,
    retry: Boolean = false,
  ) {
    gatewayConfigOperationMutex.withLock {
      ensureRuntime().signOutBrowserSession(target, retry, ::clearChatComposerGateway)
    }
  }

  internal fun gatewaySettingsEntry(
    entry: GatewayRegistryEntry,
    discovered: List<GatewayEndpoint>,
  ): GatewayRegistryEntry {
    if (entry.kind != GatewayRegistryEntryKind.DISCOVERED) return entry
    val endpoint = runtimeRef.value?.resolveGatewaySwitchEndpoint(entry, discovered) ?: return entry
    return entry.copy(host = endpoint.host, port = endpoint.port, tls = endpoint.tlsEnabled, contextPath = endpoint.contextPath)
  }

  internal fun signInToGateway(
    endpoint: GatewayEndpoint,
    launchBrowser: LaunchBrowserSignIn,
  ) {
    if (!canBeginQuickGatewayConnection(ensureRuntime())) return
    launchGatewayConnectionOperation(quickSwitch = true) { runtime, operation ->
      if (!endpoint.tlsEnabled || !runtime.matchesGatewayProxyEditDestination(endpoint)) return@launchGatewayConnectionOperation showUnavailableGateway(operation)
      withBrowserSignIn(runtime, operation, endpoint, launchBrowser) { runtime.connectSwitchingGateway(endpoint, isCurrent = operation) }
    }
  }

  private suspend fun selectGateway(
    stableId: String,
    runtime: NodeRuntime,
    operation: NodeRuntime.GatewayConnectionOperation,
    reviewed: GatewayEndpoint? = null,
  ): Boolean {
    val selected = runtime.switchToGateway(stableId, operation, reviewed)
    if (selected == GatewayTargetSelection.Unavailable) showUnavailableGateway(operation)
    return selected is GatewayTargetSelection.Selected
  }

  private suspend fun withBrowserSignIn(
    runtime: NodeRuntime,
    operation: NodeRuntime.GatewayConnectionOperation,
    endpoint: GatewayEndpoint,
    launchBrowser: LaunchBrowserSignIn?,
    replacement: GatewayCredentials? = null,
    connect: suspend () -> Boolean,
  ) {
    if (launchBrowser == null) {
      connect()
      return
    }
    withContext(Dispatchers.Main.immediate) {
      if (!operation()) return@withContext
      val sessions = nodeApp.browserSessions

      fun reportFailure() = Toast.makeText(nodeApp, nativeString("Could not open browser sign-in."), Toast.LENGTH_LONG).show()

      try {
        check(prefs.gatewayProxyPrincipal(endpoint.stableId) == null)
        val target = gatewayProxyDestination(endpoint)
        val login =
          sessions.begin(target, endpoint, replacement, prefs.gatewayRegistry.entries.value, runtime.browserCancellation(endpoint)) { keepScope ->
            runtime.browserAccountCleanup(target, endpoint.stableId, keepScope, ::clearChatComposerGateway)
          }
        operation.browserTarget = target
        val admitted =
          try {
            withContext(Dispatchers.Default) {
              runtime.drainBrowserConnections(target, operation)
              operation() && connect()
            }
          } catch (error: Throwable) {
            sessions.cancel(login)
            throw error
          }
        viewModelScope.launch(Dispatchers.Main, start = CoroutineStart.UNDISPATCHED) {
          var launched = false
          try {
            if (!admitted || !operation.awaitBrowserTrust() || !sessions.isCurrent(login)) return@launch
            launchBrowser(login.profileName)
            launched = true
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (_: Exception) {
            reportFailure()
          } finally {
            if (!launched) sessions.cancel(login)
          }
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: BrowserProfilesUnavailableException) {
        Toast.makeText(nodeApp, nativeString("Update Android System WebView to use browser sign-in."), Toast.LENGTH_LONG).show()
      } catch (_: Exception) {
        reportFailure()
      }
    }
  }

  internal fun saveGatewayConfigAndConnect(
    plan: GatewayConnectPlan,
    addition: GatewayAdditionRequest? = null,
    launchBrowser: LaunchBrowserSignIn? = null,
    onTargetAdmitted: ((String) -> Unit)? = null,
  ) {
    if (addition != null && (gatewayAdditionRequestState.value !== addition || !canBeginQuickGatewayConnection(ensureRuntime()))) return
    // Only an explicitly confirmed, still-current addition enters connection admission.
    // Opening, editing, scanning, and dismissing the dialog never reach this boundary.
    launchGatewayConnectionOperation(quickSwitch = addition != null) { runtime, operation ->
      if (addition != null && gatewayAdditionRequestState.value !== addition) return@launchGatewayConnectionOperation
      addition?.proxySaveFailure?.value = null
      val config = plan.config
      val endpoint = config.endpoint
      val proxyCredentials = (plan.proxyAuthAction as? GatewayProxyAuthAction.Save)?.credentials
      // Checked before setup-auth replacement can clear anything; the durable write rechecks.
      if (prefs.gatewayProxyPrincipal(endpoint.stableId)?.admits(proxyCredentials) == false) {
        withContext(Dispatchers.Main) {
          Toast.makeText(nodeApp, gatewayProxyAccountLockedMessage(), Toast.LENGTH_LONG).show()
        }
        return@launchGatewayConnectionOperation
      }
      val targetAlreadyPaired = pairedGateways.value.any { it.stableId == endpoint.stableId }
      val provided = GatewayCredentials(config.token, config.bootstrapToken, config.password, config.tlsFingerprintSha256).normalized()
      val preservesPairedTarget = targetAlreadyPaired && provided == GatewayCredentials() && plan.savedAuthAction == GatewaySavedAuthAction.REPLACE_ENDPOINT
      val replacesSavedAuth = plan.savedAuthAction != GatewaySavedAuthAction.PRESERVE && !preservesPairedTarget
      val staged = provided.takeIf { launchBrowser != null && addition == null && targetAlreadyPaired && replacesSavedAuth }
      val persistAuth = replacesSavedAuth && staged == null
      withBrowserSignIn(runtime, operation, endpoint, launchBrowser, staged) connect@{
        if (addition != null && targetAlreadyPaired) {
          // Keep the confirmed form and its staged login until persistence succeeds.
          if (plan.proxyAuthAction != GatewayProxyAuthAction.Keep) {
            val result = runtime.updateGatewayProxyCredentials(endpoint, proxyCredentials, ::clearChatComposerGateway, operation)
            if (result != GatewayProxySaveResult.SAVED) {
              if (operation() && gatewayAdditionRequestState.value === addition) addition.proxySaveFailure.value = result
              return@connect false
            }
          }
          dismissGatewayAddition(addition)
          // Adding an existing target selects it; Gateway credential replacement belongs to Manage Gateways.
          return@connect selectGateway(endpoint.stableId, runtime, operation)
        }
        addition?.let(::dismissGatewayAddition)
        if (onTargetAdmitted != null) withContext(Dispatchers.Main) { if (operation()) onTargetAdmitted(endpoint.stableId) }
        runtime.configureGatewayAndConnect(
          endpoint = endpoint,
          explicitAuth = if (replacesSavedAuth) NodeRuntime.GatewayConnectAuth(provided.token, provided.bootstrapToken, provided.password) else null,
          operation = operation,
          replaceAuth = persistAuth,
          changeProxy = plan.proxyAuthAction != GatewayProxyAuthAction.Keep,
          proxyCredentials = proxyCredentials,
          setupTlsFingerprint = provided.setupTlsFingerprint,
          clearComposer = { clearChatComposerGateway(endpoint.stableId) },
        ) { saveGatewayLogin ->
          prefs.setManualEnabled(true)
          prefs.setManualHost(config.host)
          prefs.setManualPort(config.port)
          prefs.setManualTls(config.tls)

          // A blank same-endpoint save means "keep access". Secrets remain runtime-owned,
          // including password-only setups that Compose deliberately cannot read back.
          if (saveGatewayLogin) prefs.saveGatewayCredentials(endpoint.stableId, provided)
          prefs.gatewayRegistry.upsert(gatewayRegistryEntry(endpoint, null))
        }
      }
    }
  }

  /** Marks onboarding complete and starts the runtime before UI observes connected-state flows. */
  fun setOnboardingCompleted(value: Boolean) {
    if (value) {
      ensureRuntime()
    }
    prefs.setOnboardingCompleted(value)
    if (value) {
      NodeForegroundService.resume(nodeApp, startNow = true)
    }
  }

  /** Re-enters gateway setup after disconnecting and clearing one-time setup credentials. */
  fun returnToGatewaySetup() {
    gatewayAdditionRequestState.value = null
    NodeForegroundService.stop(nodeApp)
    launchGatewayConfigOperation {
      nodeApp.peekRuntime()?.also { runtime ->
        attachComposerRuntime(runtime)
        runtime.prepareForGatewaySetup()
      }
      // Pairing another gateway no longer forgets existing gateways; per-gateway
      // credentials and proxy headers are removed only by forgetGateway.
      prefs.setOnboardingCompleted(false)
      _startOnboardingAtGatewaySetup.value = true
    }
  }

  /** Acknowledges the one-shot request that opens onboarding at the gateway setup step. */
  fun clearGatewaySetupStartRequest() {
    _startOnboardingAtGatewaySetup.value = false
  }

  fun grantInstalledAppsDisclosureConsent(): Unit = ensureRuntime().grantInstalledAppsDisclosureConsent()

  fun revokeInstalledAppsDisclosureConsent(): Unit = ensureRuntime().revokeInstalledAppsDisclosureConsent()

  fun setAccessibilityControlEnabled(value: Boolean): Unit = prefs.setAccessibilityControlEnabled(value)

  fun setNotificationForwardingEnabled(value: Boolean): Unit = ensureRuntime().setNotificationForwardingEnabled(value)

  fun setNotificationForwardingMode(mode: NotificationPackageFilterMode): Unit = ensureRuntime().setNotificationForwardingMode(mode)

  fun setNotificationForwardingPackages(packages: List<String>): Unit = ensureRuntime().setNotificationForwardingPackages(packages)

  fun notificationForwardingSessionKey(): String? = ensureRuntime().notificationForwardingSessionKey()

  fun setNotificationForwardingSessionKey(value: String?): Unit = ensureRuntime().setNotificationForwardingSessionKey(value)

  fun setNotificationForwardingQuietHours(
    enabled: Boolean,
    start: String,
    end: String,
  ): Boolean = ensureRuntime().setNotificationForwardingQuietHours(enabled = enabled, start = start, end = end)

  fun setVoiceScreenActive(active: Boolean): Unit = ensureRuntime().setVoiceScreenActive(active)

  /** Routes assistant intents into chat, either as a draft or queued auto-send prompt. */
  fun handleAssistantLaunch(request: AssistantLaunchRequest) {
    _requestedHomeDestination.value = HomeDestination.Chat
    val prompt = request.prompt ?: return
    val owner = currentOrProvisionalChatComposerOwner()
    if (request.autoSend) {
      pendingAssistantAutoSendMutable.value = PendingAssistantAutoSend(prompt = prompt, owner = owner)
      setChatDraft(null)
      return
    }
    pendingAssistantAutoSendMutable.value = null
    synchronized(chatDraftLock) {
      val waiting = chatDraftState.value?.takeIf { it.owner == owner && it.placement == ChatDraftPlacement.AfterExisting }
      chatDraftState.value =
        ChatDraft(text = mergeSharedChatText(prompt, waiting?.text.orEmpty()), placement = ChatDraftPlacement.AfterExisting, owner = owner)
    }
  }

  /**
   * Owns share admission through queue insertion so Activity recreation cannot cancel accepted work.
   */
  internal fun handleShareLaunchIntent(
    intent: Intent,
    initial: Boolean = false,
  ): Boolean {
    if (!shareLaunchSlots.tryAcquire()) {
      reportShareLaunchOverflow()
      return false
    }
    val retainedIntent = Intent(intent)
    viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
      try {
        shareLaunchMutex.withLock {
          val request =
            withContext(Dispatchers.IO) {
              parseShareLaunchIntent(retainedIntent, resolveShareMimeType) { uri -> sharedAttachmentDisplayName(nodeApp.contentResolver, uri) }
            } ?: return@withLock
          if (!enqueueShareLaunch(request, initial)) reportShareLaunchOverflow()
        }
      } finally {
        shareLaunchSlots.release()
      }
    }
    return true
  }

  /** Call once the launch intent was routed; admission is serialized, so its share is parked by then. */
  internal fun offerRestoredShares() {
    viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
      shareLaunchMutex.withLock { launchShareParked.value = true }
    }
  }

  internal fun reportShareLaunchOverflow(count: Int = 1) {
    if (count <= 0) return
    synchronized(shareLaunchOverflowLock) {
      pendingShareLaunchOverflowCount += count
      shareLaunchOverflowRevisionMutable.value += 1
    }
  }

  internal fun takeShareLaunchOverflowCount(): Int =
    synchronized(shareLaunchOverflowLock) {
      pendingShareLaunchOverflowCount.also {
        pendingShareLaunchOverflowCount = 0
      }
    }

  /** Asks again for shares whose chat was not chosen before the process died. */
  private fun restoreWaitingShares(snapshot: Bundle) {
    val restore = snapshot.isFromEarlierProcess()
    waitingSharesFromSnapshot(snapshot).forEach { saved ->
      val share = if (restore) saved.copy(id = chatShareDraftSeq.incrementAndGet()) else saved
      if (!restore || chatShareDraftQueue.enqueue(share, owner = null)) warmShareIds += share.id
    }
  }

  /** Parks shared content until the user picks its chat; sending still requires an explicit tap. */
  private fun enqueueShareLaunch(
    request: ShareLaunchRequest,
    initial: Boolean,
  ): Boolean {
    // Android replays the launch intent after process death; the earlier answer still stands.
    val choice = if (initial) savedStateHandle.get<ArrayList<String>>(INITIAL_SHARE_CHOICE) else null
    if (choice?.isEmpty() == true) return true
    // Older versions saved no choice, only the chat that already holds the share's text.
    val chosenOwner = (choice ?: restoredInitialShare.takeIf { initial })?.let(::chatComposerOwnerFromCheckpointValues)
    val text = request.text.takeUnless { initial && restoredInitialShare != null }
    if (text == null && request.attachments.isEmpty() && request.skipped.isEmpty()) {
      // The text already reached its chat, whose draft restores itself; only the chat is not open.
      if (chosenOwner != null && reopenChosenChatAfterProcessDeath(chosenOwner)) openSharedChat()
      return true
    }
    val id = chatShareDraftSeq.incrementAndGet()
    val owner =
      when {
        chosenOwner != null -> chosenOwner

        // Nothing importable leaves no choice to make; the open chat only explains what was omitted.
        text == null && request.attachments.isEmpty() -> captureChatShareOwner()

        else -> null
      }
    val accepted =
      chatShareDraftQueue.enqueue(
        ChatShareDraft(
          id = id,
          text = text,
          attachments = request.attachments,
          skipped = request.skipped,
        ),
        owner,
        // The launch share is replayed only after the shares that followed it were restored.
        laterShares = if (initial) warmShareIds else emptySet(),
      )
    if (!accepted) return false
    if (initial && text != null) initialShareDraftId = id
    if (owner != null) {
      openSharedChat()
    } else if (initial) {
      initialShareAwaitingChatId = id
    } else {
      warmShareIds += id
    }
    if (chosenOwner != null) reopenChosenChatAfterProcessDeath(chosenOwner)
    return true
  }

  /** Chat selection dies with the process; without this the replayed share waits in a chat that is not open. */
  private fun reopenChosenChatAfterProcessDeath(owner: ChatComposerOwner): Boolean {
    if (savedStateHandle.get<Long>(INITIAL_SHARE_PROCESS) == Process.getStartElapsedRealtime()) return false
    savedStateHandle[INITIAL_SHARE_PROCESS] = Process.getStartElapsedRealtime()
    viewModelScope.launch { runtimeRef.filterNotNull().first().reopenChatSession(owner) }
    return true
  }

  private fun assignShareToOpenChat(id: Long) {
    val owner = captureChatShareOwner()
    if (!chatShareDraftQueue.assignOwner(id, owner)) return
    rememberInitialShareChoice(id, ArrayList(owner.toCheckpointValues()))
    openSharedChat()
  }

  private fun rememberInitialShareChoice(
    id: Long,
    choice: ArrayList<String>,
  ) {
    if (id != initialShareAwaitingChatId) return
    savedStateHandle[INITIAL_SHARE_CHOICE] = choice
    savedStateHandle[INITIAL_SHARE_PROCESS] = Process.getStartElapsedRealtime()
  }

  private fun openSharedChat() {
    _requestedHomeDestination.value = HomeDestination.Chat
    pendingAssistantAutoSendMutable.value = null
  }

  internal fun addShareToChat(
    id: Long,
    sessionKey: String,
    ownerAgentId: String?,
  ) {
    if (chatShareDraftQueue.awaitingChat.value?.id != id) return
    switchChatSession(sessionKey, ownerAgentId)
    assignShareToOpenChat(id)
  }

  /** Needs no Gateway, so a share still has a destination while no thread list is available. */
  internal fun addShareToCurrentChat(id: Long) {
    if (chatShareDraftQueue.awaitingChat.value?.id == id) assignShareToOpenChat(id)
  }

  /** False means no chat could open; the share keeps waiting, so the user can retry or pick an existing chat. */
  internal fun addShareToNewChat(id: Long): Boolean {
    if (chatShareDraftQueue.awaitingChat.value?.id != id) return true
    if (!startNewChat()) return false
    assignShareToOpenChat(id)
    return true
  }

  internal fun discardShareAwaitingChat(id: Long) {
    chatShareDraftQueue.discardAwaitingChat(id)
    rememberInitialShareChoice(id, arrayListOf())
  }

  internal suspend fun sharedAttachmentName(attachment: SharedAttachment): String? =
    withContext(Dispatchers.IO) {
      // The sending app owns this provider; a failed name lookup must not hide the chat list.
      sharedAttachmentNameOrNull(attachment.uri) { sharedAttachmentDisplayName(nodeApp.contentResolver, it) }
    }

  fun clearRequestedHomeDestination() {
    _requestedHomeDestination.value = null
  }

  fun requestHomeDestination(destination: HomeDestination) {
    _requestedHomeDestination.value = destination
  }

  internal fun restoreRejectedReply(
    target: ConversationNotificationTarget,
    rejectedReply: String?,
  ) {
    if (rejectedReply == null) return
    val owner = target.toComposerOwner()
    chatComposerState.textDrafts[owner] = mergeSharedChatText(rejectedReply, chatComposerState.textDrafts[owner])
  }

  internal fun openConversationNotification(
    target: ConversationNotificationTarget,
    rejectedReply: String? = null,
  ) {
    restoreRejectedReply(target, rejectedReply)
    // Like the picker, an explicit open supersedes older queued UI navigation.
    // Runtime selection separately protects already accepted connections.
    launchGatewayConnectionOperation { runtime, isCurrent ->
      when (val selection = runtime.openConversationNotificationTarget(target, isCurrent)) {
        is GatewayTargetSelection.Selected -> {
          if (isCurrent() && selection.isCurrent()) {
            runtime.finishGatewayConnectionOperation(isCurrent, unlessHandedOff = true)
            _requestedHomeDestination.value = HomeDestination.Chat
          }
        }

        GatewayTargetSelection.Unavailable -> {
          showUnavailableGateway(isCurrent)
        }

        GatewayTargetSelection.Retired -> {
          return@launchGatewayConnectionOperation
        }
      }
    }
  }

  internal fun consumeChatDraft(
    expected: ChatDraft,
    owner: ChatComposerOwner,
    mainSessionKey: String,
  ): ChatDraft? =
    synchronized(chatDraftLock) {
      val current = chatDraftState.value
      if (current !== expected) return@synchronized null
      val claimed = claimChatDraftForOwner(current, owner, mainSessionKey) ?: return@synchronized null
      chatDraftState.value = null
      claimed
    }

  internal fun setChatDraft(value: ChatDraft?) {
    synchronized(chatDraftLock) {
      chatDraftState.value = value
    }
  }

  internal fun acknowledgeChatShareDraft(
    id: Long,
    owner: ChatComposerOwner,
  ): Boolean {
    if (!chatShareDraftQueue.acknowledgeHead(id, owner)) return false
    if (id == initialShareDraftId) chatComposerState.textDrafts.acknowledgeInitialShareText(owner)
    return true
  }

  internal suspend fun withChatShareDraftLease(
    id: Long,
    owner: ChatComposerOwner,
    block: suspend () -> Unit,
  ): Boolean = chatShareDraftQueue.withHeadLease(id, owner, block)

  internal fun chatShareDraftTargetsOwner(
    id: Long,
    owner: ChatComposerOwner,
    mainSessionKey: String,
  ): Boolean {
    val captured = chatShareDraftQueue.ownerOf(id) ?: return false
    return captured == owner || shouldMigrateComposerDraft(captured, owner, mainSessionKey)
  }

  internal fun chatShareDraftForOwner(
    owner: ChatComposerOwner,
    mainSessionKey: String,
  ): ChatShareDraft? =
    chatShareDraftQueue.queued.value.firstOrNull { draft ->
      chatShareDraftTargetsOwner(draft.id, owner, mainSessionKey)
    }

  internal fun resolveChatShareDraftOwner(
    id: Long?,
    owner: ChatComposerOwner,
    mainSessionKey: String,
  ) {
    if (id == null) return
    val captured = chatShareDraftQueue.ownerOf(id) ?: return
    if (shouldMigrateComposerDraft(captured, owner, mainSessionKey)) {
      chatShareDraftQueue.migrateOwner(captured, owner)
    }
  }

  /** Chooses what the draft answers, or clears it. The text already written stays as it is. */
  internal fun setChatReply(
    target: ChatReplyTarget?,
    owner: ChatComposerOwner,
  ): Boolean {
    if (!isCurrentChatComposerOwner(owner)) return false
    pendingAssistantAutoSendMutable.value = null
    chatComposerState.replies[owner] = target
    return true
  }

  /** Adds a passage below what is already written, without sending. */
  internal fun quoteInChatDraft(
    text: String,
    owner: ChatComposerOwner,
  ) {
    if (!isCurrentChatComposerOwner(owner)) return
    pendingAssistantAutoSendMutable.value = null
    setChatDraft(ChatDraft(text = text, placement = ChatDraftPlacement.AfterExisting, owner = owner))
  }

  /** Sends [text] as the next message from the person who tapped, or returns it to the draft if refused. */
  internal fun sendChatFollowUp(
    text: String,
    owner: ChatComposerOwner,
  ) {
    pendingAssistantAutoSendMutable.compareAndSet(null, PendingAssistantAutoSend(text, owner))
  }

  /** Claims an assistant prompt before sending so Compose effect restarts cannot dispatch it twice. */
  internal fun dispatchPendingAssistantAutoSend(
    pending: PendingAssistantAutoSend,
    thinking: String,
  ) {
    val prompt = pending.prompt.trim().ifEmpty { return }
    if (!chatHealthOk.value || pendingRunCount.value > 0) return
    if (!isCurrentChatComposerOwner(pending.owner)) return
    if (runtimeRef.value?.chat?.isCurrentComposerOwner(pending.owner) != true) return
    val operation =
      synchronized(assistantAutoSendLock) {
        if (!_assistantAutoSendInFlight.compareAndSet(false, true)) return
        val composerSendId =
          if (pendingAssistantAutoSendMutable.value == pending) chatComposerState.tryBeginTrackedSend(pending.owner) else null
        if (composerSendId == null) {
          _assistantAutoSendInFlight.value = false
          return
        }
        val started =
          AssistantAutoSendOperation(
            owner = pending.owner,
            pendingId = pending.id,
            composerSendId = composerSendId,
          )
        assistantAutoSendOperation = started
        started
      }
    viewModelScope.launch {
      try {
        val accepted =
          ensureRuntime().sendChatForOwnerAwaitAcceptance(
            owner = pending.owner,
            message = prompt,
            thinking = thinking,
            attachments = emptyList(),
            idempotencyKey = UUID.randomUUID().toString(),
          )
        if (accepted) {
          pendingAssistantAutoSendMutable.update { current ->
            clearCompletedAssistantAutoSend(current, operation.pendingId)
          }
        } else {
          val current = pendingAssistantAutoSendMutable.value
          if (current?.id == operation.pendingId && pendingAssistantAutoSendMutable.compareAndSet(current, null)) {
            // Refusal can mean owner validation changed before admission. Preserve the one-shot
            // prompt as editable text, using the operation owner that alias migration updates.
            val currentDraft = chatComposerState.textDrafts[operation.owner]
            chatComposerState.textDrafts[operation.owner] = retainRefusedAssistantPrompt(current.prompt, currentDraft)
          }
        }
      } finally {
        synchronized(assistantAutoSendLock) {
          if (assistantAutoSendOperation === operation) {
            chatComposerState.finishTrackedSend(operation.composerSendId)
            assistantAutoSendOperation = null
            // Observable releases wake a prompt blocked by this or a manual send admission.
            _assistantAutoSendInFlight.value = false
          }
        }
      }
    }
  }

  internal fun acknowledgeTalkModeFailure(notice: TalkFailureNotice): Unit = ensureRuntime().acknowledgeTalkModeFailure(notice)

  internal fun isLocalMicrophoneInUse(): Boolean = ensureRuntime().isLocalMicrophoneInUse()

  internal suspend fun checkTalkSetup(): GatewayTalkSetupReadiness = ensureRuntime().checkTalkSetup()

  internal fun requireTalkSetup() {
    talkSetupCheckMutable.value = TalkSetupCheck.Needed
  }

  internal fun clearTalkSetupCheck() {
    talkSetupCheckMutable.value = null
  }

  internal fun repeatTalkSetupCheck() {
    if (talkSetupCheckMutable.value == TalkSetupCheck.Checking) return
    talkSetupCheckMutable.value = TalkSetupCheck.Checking
    viewModelScope.launch {
      val result = if (checkTalkSetup().launch.requiresSetup) TalkSetupCheck.Needed else TalkSetupCheck.Ready
      // A Gateway change clears the check, so a late answer cannot describe the new Gateway.
      talkSetupCheckMutable.compareAndSet(TalkSetupCheck.Checking, result)
    }
  }

  internal fun selectedTalkTarget(): SelectedTalkTarget = ensureRuntime().selectedTalkTarget()

  internal fun startTalkAfterPermission(target: SelectedTalkTarget): Unit = ensureRuntime().startTalkAfterPermission(target)

  internal data class TalkAudioState(
    val microphoneMuted: Boolean,
    val playbackEnabled: Boolean,
  )

  internal fun currentTalkAudioState(): TalkAudioState =
    TalkAudioState(
      microphoneMuted = ensureRuntime().talkMicrophoneMuted.value,
      playbackEnabled = speakerEnabled.value,
    )

  internal suspend fun shouldStartWebRtcTalk(target: SelectedTalkTarget): Boolean = ensureRuntime().shouldStartWebRtcTalk(target)

  internal fun requireLiveCameraTransport(target: SelectedTalkTarget) {
    ensureRuntime().requireLiveCameraTransport(target)
  }

  internal fun prepareLiveCameraSession(target: SelectedTalkTarget): ai.openclaw.app.voice.LiveCameraSession = ensureRuntime().prepareLiveCameraSession(target, ::reportLiveCameraCleanupFailure)

  private val liveCallEndUnconfirmedMutable = MutableStateFlow(false)
  internal val liveCallEndUnconfirmed: StateFlow<Boolean> = liveCallEndUnconfirmedMutable

  private fun reportLiveCameraCleanupFailure() {
    liveCallEndUnconfirmedMutable.value = true
  }

  internal fun acknowledgeLiveCallEnd() {
    liveCallEndUnconfirmedMutable.value = false
  }

  internal fun closeLiveCameraSession(session: ai.openclaw.app.voice.LiveCameraSession): Job {
    session.stop()
    return viewModelScope.launch {
      try {
        session.close()
      } catch (failure: CancellationException) {
        throw failure
      } catch (_: Exception) {
        reportLiveCameraCleanupFailure()
      }
    }
  }

  fun setTalkModeEnabled(enabled: Boolean): Unit = ensureRuntime().setTalkModeEnabled(enabled)

  fun setTalkMicrophoneMuted(muted: Boolean): Unit = ensureRuntime().setTalkMicrophoneMuted(muted)

  internal suspend fun requestRecordAudioPermission(): Boolean {
    val requester = permissionRequester ?: return false
    return runCatchingCancellable {
      requester.requestRecordAudioFromComposer()
    }.getOrDefault(false)
  }

  internal suspend fun showSettingsForPermanentDenials(grants: Map<String, Boolean>) {
    permissionRequester?.showSettingsForPermanentDenials(grants)
  }

  internal fun tryAcquireVoiceNoteMic(): Boolean = runtimeRef.value?.tryAcquireVoiceNoteMic() == true

  internal fun releaseVoiceNoteMic() {
    runtimeRef.value?.releaseVoiceNoteMic()
  }

  internal fun tryAcquireDictationMic(): Boolean = runtimeRef.value?.tryAcquireDictationMic() == true

  internal fun releaseDictationMic() {
    runtimeRef.value?.releaseDictationMic()
  }

  fun setSpeakerEnabled(enabled: Boolean): Unit = ensureRuntime().setSpeakerEnabled(enabled)

  fun setPreferredAudioInputDevice(key: String?): Unit = ensureRuntime().setPreferredAudioInputDevice(key)

  internal fun observeAudioInputDevices(onChanged: (List<AudioInputDeviceOption>) -> Unit): AutoCloseable = AndroidAudioInputSession.observeAvailableDevices(getApplication(), onChanged)

  fun setVoiceWakeEnabled(enabled: Boolean): Unit = ensureRuntime().setVoiceWakeEnabled(enabled)

  fun setVoiceWakeWords(values: List<String>): Unit = ensureRuntime().setVoiceWakeWords(values)

  internal fun acknowledgeVoiceWakeWordsSave(): Unit = ensureRuntime().acknowledgeVoiceWakeWordsSave()

  fun refreshVoiceWakePermission(): Unit = ensureRuntime().refreshVoiceWakePermission()

  private fun syncQueuedAppearancePreference(
    key: String,
    value: String?,
  ) {
    // Startup or reconnect can publish a profile after the target snapshot but
    // before persistence. Notify its current owner after every queued edit.
    val runtime = runtimeRef.value ?: return
    viewModelScope.launch(Dispatchers.Default) {
      runtime.setProfileAppearancePreference(key, value)
    }
  }

  fun setAppearanceTextScale(scale: AppearanceTextScale): Unit = prefs.setAppearanceTextScale(scale)

  fun setAppearanceThemeMode(mode: AppearanceThemeMode) = setAppearancePreference("ui.themeMode", mode, prefs::setAppearanceThemeMode) { it.rawValue }

  fun setAppearanceThemeFamily(family: AppearanceThemeFamily) = setAppearancePreference("ui.theme", family, prefs::setAppearanceThemeFamily) { it.rawValue }

  fun setAppearanceAccentArgb(argb: Long?) = setAppearancePreference("ui.accent", argb, prefs::setAppearanceAccentArgb, ::appearanceAccentPreferenceValue)

  private fun <T> setAppearancePreference(
    key: String,
    value: T,
    save: (value: T, pendingSync: Boolean, pendingScope: AppearancePreferenceScope?, retainLocal: Boolean) -> Unit,
    preferenceValue: (T) -> String?,
  ) {
    val pendingScope = runtimeRef.value?.appearancePreferenceScopeForEdit()
    val retainLocal = pendingScope == null
    save(value, !retainLocal, pendingScope, retainLocal)
    if (!retainLocal) syncQueuedAppearancePreference(key, preferenceValue(value))
  }

  fun refreshGatewayConnection() {
    launchGatewayConnectionOperation { runtime, isCurrent -> runtime.refreshGatewayConnection(isCurrent) }
  }

  fun enterGatewayFingerprintManually() {
    launchGatewayConnectionOperation { runtime, isCurrent -> runtime.refreshGatewayConnection(isCurrent, manualTlsTrust = true) }
  }

  fun loadGatewaySettings(): Unit = queueRuntimeStartup()

  fun rescanGateways() {
    viewModelScope.launch(Dispatchers.Default) { ensureRuntime().rescanGateways() }
  }

  fun startGatewayDiscovery(): Job =
    viewModelScope.launch(Dispatchers.Default) {
      ensureRuntime().discoverGateways()
    }

  fun connect(endpoint: GatewayEndpoint) {
    launchGatewayConnectionOperation { runtime, isCurrent -> runtime.connectSwitchingGateway(endpoint, isCurrent = isCurrent) }
  }

  fun connect(
    endpoint: GatewayEndpoint,
    token: String?,
    bootstrapToken: String?,
    password: String?,
  ) {
    launchGatewayConnectionOperation { runtime, isCurrent ->
      runtime.connectSwitchingGateway(
        endpoint,
        NodeRuntime.GatewayConnectAuth(
          token = token,
          bootstrapToken = bootstrapToken,
          password = password,
        ),
        isCurrent = isCurrent,
      )
    }
  }

  fun openGatewaySettings() {
    requestedSettingsRouteState.value = SettingsRoute.Gateway
    _requestedHomeDestination.value = HomeDestination.Settings
  }

  internal fun switchGatewayFromSidebar(
    stableId: String,
    reviewed: GatewayEndpoint? = null,
  ) {
    val runtime = ensureRuntime()
    // Read owners now; Compose's last enabled state is not admission authority.
    if (stableId == runtime.gatewayConnectionHandoff.value.focusedStableId) return
    if (!canBeginQuickGatewayConnection(runtime)) return
    launchGatewayConnectionOperation(quickSwitch = true) { owner, operation -> selectGateway(stableId, owner, operation, reviewed) }
  }

  private fun canBeginQuickGatewayConnection(runtime: NodeRuntime): Boolean {
    if (runtime.gatewayConnectionHandoff.value.pending) return false
    if (chatComposerState.hasPendingGatewaySwitchWork(currentOrProvisionalChatComposerOwner())) {
      Toast.makeText(nodeApp, nativeString("Finish importing media or wait for sending before switching gateways."), Toast.LENGTH_LONG).show()
      return false
    }
    return true
  }

  fun switchToGateway(
    stableId: String,
    reviewed: GatewayEndpoint? = null,
  ) {
    launchGatewayConnectionOperation { runtime, operation -> selectGateway(stableId, runtime, operation, reviewed) }
  }

  /** Switches only if [address] is still where [stableId] would connect, so a late change cannot redirect a confirmed review. */
  internal fun switchToReviewedGateway(
    stableId: String,
    address: String,
    fromSidebar: Boolean = false,
  ): Boolean {
    val entry = pairedGateways.value.firstOrNull { it.stableId == stableId } ?: return false
    val target = gatewaySettingsEntry(entry, gateways.value)
    if (savedGatewayAddress(target) != address) return false
    val reviewed = GatewayEndpoint(stableId, target.displayName, target.host ?: return false, target.port ?: return false, tlsEnabled = target.tls, contextPath = target.contextPath)
    if (fromSidebar) switchGatewayFromSidebar(stableId, reviewed) else switchToGateway(stableId, reviewed)
    return true
  }

  private suspend fun showUnavailableGateway(isCurrent: () -> Boolean) =
    withContext(Dispatchers.Main) {
      if (!isCurrent()) return@withContext
      Toast.makeText(nodeApp, nativeString("Gateway unavailable"), Toast.LENGTH_LONG).show()
      requestedSettingsRouteState.value = SettingsRoute.Gateway
      _requestedHomeDestination.value = HomeDestination.Settings
    }

  fun setGatewayConnectionEnabled(
    stableId: String,
    enabled: Boolean,
  ): Unit = ensureRuntime().setGatewayConnectionEnabled(stableId, enabled)

  fun forgetGateway(stableId: String) {
    launchGatewayConfigOperation { isCurrent ->
      if (ensureRuntime().forgetGateway(stableId, isCurrent)) ConversationReplyNotifier(nodeApp).retireGateway(stableId.trim())
    }
  }

  suspend fun renameGateway(
    stableId: String,
    name: String,
  ): Boolean = withContext(Dispatchers.IO) { prefs.gatewayRegistry.rename(stableId, name) }

  fun disconnect() {
    gatewayConfigOperationSeq.incrementAndGet()
    NodeForegroundService.stop(nodeApp)
  }

  private fun launchGatewayConnectionOperation(
    quickSwitch: Boolean = false,
    action: suspend (NodeRuntime, NodeRuntime.GatewayConnectionOperation) -> Unit,
  ) {
    val createIntent = {
      val processIntent = resumeNodeServiceForConnection()
      val sequence = gatewayConfigOperationSeq.incrementAndGet()
      val isCurrent = { sequence == gatewayConfigOperationSeq.get() && processIntent() }
      isCurrent
    }
    // Preserve resume-before-startup for existing callers; a rejected quick switch has no service intent.
    val existingCallerIntent = if (quickSwitch) null else createIntent()
    // Publish owner-held admission before dispatch: returning Unit never means the handoff completed.
    viewModelScope.launch(Dispatchers.Default, start = if (quickSwitch) CoroutineStart.UNDISPATCHED else CoroutineStart.DEFAULT) {
      val runtime = ensureRuntime()
      val operation =
        if (quickSwitch) {
          nodeApp.beginQuickGatewayConnectionOperation(runtime, createIntent)
        } else {
          runtime.beginGatewayConnectionOperation(requireNotNull(existingCallerIntent))
        }
      if (operation == null) {
        if (quickSwitch && runtime.hasActiveGatewaySwitchAudio()) {
          withContext(Dispatchers.Main) {
            Toast.makeText(nodeApp, nativeString("Finish recording or stop dictation or Talk before switching gateways."), Toast.LENGTH_LONG).show()
          }
        }
        return@launch
      }
      try {
        withContext(Dispatchers.Default) {
          gatewayConfigOperationMutex.withLock {
            if (operation()) action(runtime, operation)
          }
        }
      } finally {
        runtime.finishGatewayConnectionOperation(operation, unlessHandedOff = true)
      }
    }
  }

  private fun launchGatewayConfigOperation(action: suspend (isCurrent: () -> Boolean) -> Unit) {
    // Superseding intent retires queued work. Auth reset may suspend, so its caller
    // also rechecks this same operation before publishing replacement credentials.
    val operation = gatewayConfigOperationSeq.incrementAndGet()
    val isCurrent = { operation == gatewayConfigOperationSeq.get() }
    viewModelScope.launch(Dispatchers.Default) {
      gatewayConfigOperationMutex.withLock {
        if (isCurrent()) action(isCurrent)
      }
    }
  }

  fun acceptGatewayTrustPrompt(
    prompt: NodeRuntime.GatewayTrustPrompt,
    manualFingerprint: String? = null,
  ) {
    runtimeRef.value?.acceptGatewayTrustPrompt(prompt, manualFingerprint)
  }

  fun useSystemGatewayTrustPrompt(prompt: NodeRuntime.GatewayTrustPrompt) {
    runtimeRef.value?.useSystemGatewayTrustPrompt(prompt)
  }

  fun declineGatewayTrustPrompt(prompt: NodeRuntime.GatewayTrustPrompt) {
    runtimeRef.value?.declineGatewayTrustPrompt(prompt)
  }

  internal suspend fun resolveInlineWidgetResource(
    path: String,
    failedResource: ChatWidgetResource?,
  ) = ensureRuntime().resolveInlineWidgetResource(path, failedResource)

  internal suspend fun loadChatImageArtifact(artifactId: String) = ensureRuntime().chat.loadImageArtifact(artifactId)

  internal suspend fun loadChatOutboxImagePreview(attachment: ai.openclaw.app.chat.ChatOutboxAttachment) = ensureRuntime().chat.loadOutboxImagePreview(attachment)

  internal suspend fun loadChatMediaArtifact(
    artifactId: String,
    kind: GatewayMediaKind,
    playbackRendition: Boolean,
  ) = ensureRuntime().chat.loadMediaArtifact(artifactId, kind, playbackRendition)

  /** Saves and shares run here so they outlive the message row that started them. */
  internal val chatAttachmentExporter: ChatAttachmentExporter by lazy {
    ChatAttachmentExporter(getApplication(), viewModelScope, ::fetchChatAttachment) { ensureRuntime().frontChat.attachmentOwner() }
  }

  private suspend fun fetchChatAttachment(
    descriptor: ChatAttachmentDescriptor,
    openSink: GatewayMediaSink,
    onProgress: (written: Long, total: Long?) -> Unit,
  ): GatewayMediaDownload {
    val runtime = ensureRuntime()

    fun unavailable() = ChatAttachmentUnavailable(connected = runtime.gatewayConnectionDisplay.value.isConnected)
    return when (val source = descriptor.source) {
      is ChatExportSource.Artifact -> {
        val loaded = runtime.frontChat.loadMediaArtifact(source.artifactId, source.kind, playbackRendition = false, download = true) ?: throw unavailable()
        loaded.copyTo(openSink, GatewayMediaKind.MAXIMUM_DOWNLOAD_BYTES, onProgress)
      }

      is ChatExportSource.Image -> {
        val image = runtime.frontChat.loadImageArtifact(source.loadKey) ?: throw unavailable()
        copyBytesTo(image.bytes, image.mimeType, openSink, GatewayMediaKind.Image.maximumBufferedBytes, onProgress)
      }

      is ChatExportSource.Inline -> {
        val bytes = Base64.decode(source.base64, Base64.DEFAULT)
        copyBytesTo(bytes, descriptor.mimeType, openSink, GatewayMediaKind.Image.maximumBufferedBytes, onProgress)
      }

      is ChatExportSource.SessionFile -> {
        val file = runtime.frontChat.loadSessionFile(source.path) ?: throw unavailable()
        copyBytesTo(file.bytes, file.mimeType, openSink, GatewayMediaKind.MAXIMUM_DOWNLOAD_BYTES, onProgress)
      }
    }
  }

  fun refreshModelCatalog(): Unit = ensureRuntime().refreshModelCatalog()

  fun refreshProviderModels(refresh: Boolean = false): Unit = ensureRuntime().refreshProviderModels(refresh)

  fun refreshTalkSetupReadiness(): Unit = ensureRuntime().refreshTalkSetupReadiness()

  fun refreshAgents(): Unit = ensureRuntime().refreshAgents()

  fun refreshCronJobs(): Unit = ensureRuntime().refreshCronJobs()

  fun loadCronJobDetail(id: String): Unit = ensureRuntime().loadCronJobDetail(id)

  fun refreshCronJobDetail(id: String): Unit = ensureRuntime().refreshCronJobDetail(id)

  fun refreshCronRunHistory(id: String): Unit = ensureRuntime().refreshCronRunHistory(id)

  fun loadOlderCronRuns(id: String): Unit = ensureRuntime().loadOlderCronRuns(id)

  fun clearCronJobDetail(): Unit = ensureRuntime().clearCronJobDetail()

  fun dismissCronActionNotice(id: String): Unit = ensureRuntime().dismissCronActionNotice(id)

  fun runCronJob(id: String): Unit = ensureRuntime().runCronJob(id)

  fun setCronJobEnabled(
    id: String,
    enabled: Boolean,
    configRevision: String?,
  ): Unit = ensureRuntime().setCronJobEnabled(id = id, enabled = enabled, configRevision = configRevision)

  fun createCronJob(
    job: CronNewJob,
    agentId: String?,
  ): Unit = ensureRuntime().createCronJob(job, agentId)

  internal suspend fun loadEffectiveToolNames(agentId: String?): List<String>? = runtimeRef.value?.loadEffectiveToolNames(agentId)

  fun updateCronJob(
    original: GatewayCronJobDetail,
    edit: GatewayCronJobEdit,
  ): Unit = ensureRuntime().updateCronJob(original = original, edit = edit)

  fun deleteCronJob(
    id: String,
    configRevision: String?,
  ): Unit = ensureRuntime().deleteCronJob(id, configRevision)

  fun refreshUsage(): Unit = ensureRuntime().refreshUsage()

  fun clearAgentUsageReport(): Unit = ensureRuntime().clearAgentUsageReport()

  fun loadUsageReport(query: UsageQuery): Unit = ensureRuntime().loadUsageReport(query)

  fun refreshSkills(): Unit = ensureRuntime().refreshSkills()

  fun setSkillEnabled(
    skillKey: String,
    enabled: Boolean,
  ): Unit = ensureRuntime().setSkillEnabled(skillKey, enabled)

  fun searchClawHubSkills(query: String): Unit = ensureRuntime().searchClawHubSkills(query)

  fun refreshPlugins(): Unit = ensureRuntime().refreshPlugins()

  fun loadPluginListing(catalogId: String): Unit = ensureRuntime().loadPluginListing(catalogId)

  fun setPluginEnabled(
    pluginId: String,
    enabled: Boolean,
  ): Unit = ensureRuntime().setPluginEnabled(pluginId, enabled)

  fun dismissPluginChange(pluginId: String): Unit = ensureRuntime().dismissPluginChange(pluginId)

  fun installPlugin(catalogId: String): Unit = ensureRuntime().installPlugin(catalogId)

  fun dismissPluginInstall(catalogId: String): Unit = ensureRuntime().dismissPluginInstall(catalogId)

  fun openClawHubRelease(skill: GatewayClawHubSkillSummary): Unit = ensureRuntime().openClawHubRelease(skill)

  fun reloadClawHubRelease(): Unit = ensureRuntime().reloadClawHubRelease()

  fun closeClawHubRelease(): Unit = ensureRuntime().closeClawHubRelease()

  fun installClawHubRelease(reference: String) {
    ensureRuntime().installClawHubRelease(reference)
  }

  fun refreshNodesDevices(): Unit = ensureRuntime().refreshNodesDevices()

  internal fun selfDeviceId(): String = ensureRuntime().selfDeviceId()

  fun requestNodeAccess(): Unit = ensureRuntime().requestNodeAccess()

  fun approveNodeCapabilities(requestId: String): Unit = ensureRuntime().approveNodeCapabilities(requestId)

  fun approveDevicePairing(
    requestId: String,
    deviceId: String,
  ): Unit = ensureRuntime().approveDevicePairing(requestId, deviceId)

  fun rejectDevicePairing(requestId: String): Unit = ensureRuntime().rejectDevicePairing(requestId)

  fun removePairedDevice(deviceId: String): Unit = ensureRuntime().removePairedDevice(deviceId)

  fun refreshExecApprovals(): Unit = ensureRuntime().refreshExecApprovals()

  fun setChatWrapCodeLines(value: Boolean): Unit = prefs.setChatWrapCodeLines(value)

  fun setChatEndPullEnabled(value: Boolean): Unit = prefs.setChatEndPullEnabled(value)

  fun setChatEndPullDestination(value: ChatEndPullDestination): Unit = prefs.setChatEndPullDestination(value)

  internal fun setChatFollowUpMode(value: ChatFollowUpMode): Unit = prefs.setChatFollowUpMode(value)

  internal fun setChatDisplayPreference(
    preference: ChatDisplayPreference,
    value: Boolean,
  ) {
    prefs.setChatDisplayPreference(preference, value)
    val runtime = runtimeRef.value ?: return
    viewModelScope.launch(Dispatchers.Default) { runtime.chatSettings.share(preference) }
  }

  fun refreshChatVerbosity() {
    val runtime = ensureRuntime()
    viewModelScope.launch(Dispatchers.Default) { runtime.chatSettings.refresh() }
  }

  internal suspend fun saveChatVerbosity(value: ChatVerbosity): Boolean = withContext(Dispatchers.Default) { ensureRuntime().chatSettings.saveVerbosity(value) }

  fun resolveExecApproval(
    id: String,
    decision: String,
  ): Unit = ensureRuntime().resolveExecApproval(id = id, decision = decision)

  internal fun dismissExecApprovalsNotice(expected: GatewayExecApprovalNotice): Unit = ensureRuntime().dismissExecApprovalsNotice(expected)

  fun refreshChannels(): Unit = ensureRuntime().refreshChannels()

  fun refreshHealthLogs(): Unit = ensureRuntime().refreshHealthLogs()

  fun loadCurrentChat(): Unit = ensureRuntime().loadCurrentChat()

  internal val sideChat: StateFlow<SideChat?> = runtimeState(initial = null) { it.sideChats.current }

  /** The open chat, or the side chat when [owner] is its owner. */
  internal fun chatControllerFor(owner: ChatComposerOwner): ChatController = ensureRuntime().let { it.sideChats.controllerFor(owner) ?: it.chat }

  internal fun canOpenSideChat(): Boolean = runtimeRef.value?.sideChats?.canOpen() == true

  /** Forks the open chat. A [question] leaves the draft and sends itself once the side chat is ready. */
  internal fun openSideChat(question: String? = null) {
    val sideChats = runtimeRef.value?.sideChats ?: return
    val parent = currentChatComposerOwner() ?: return
    val drafts = chatComposerState.textDrafts
    val typed = drafts[parent]
    viewModelScope.launch {
      val opened = sideChats.open() ?: return@launch
      if (question == null) return@launch
      if (drafts[parent] == typed) drafts[parent] = ""
      drafts[opened.owner] = question
      combine(opened.controller.healthOk, sideChats.current) { ready, shown -> ready || shown !== opened }.first { it }
      if (sideChats.current.value === opened && drafts[opened.owner] == question) {
        beginChatComposerSend(opened.owner, opened.controller.thinkingLevel.value)
      }
    }
  }

  /** Ends the side chat after its last send settles. A message the Gateway never took becomes that chat's draft. */
  internal fun closeSideChat(sideChat: SideChat) {
    if (runtimeRef.value?.sideChats?.hide(sideChat) != true) return
    if (talkModeEnabled.value) setTalkModeEnabled(false)
    viewModelScope.launch {
      chatComposerState.sendStates.first { it[sideChat.owner]?.activeOperationIds.isNullOrEmpty() }
      val unsent =
        sideChat.controller.outboxItems.value
          .filter { it.status == ChatOutboxStatus.Queued || it.status == ChatOutboxStatus.Failed }
          .map { it.text }
      val drafts = chatComposerState.textDrafts
      if (unsent.isNotEmpty()) drafts[sideChat.owner] = (unsent + drafts[sideChat.owner]).filter(String::isNotBlank).joinToString("\n\n")
      sideChat.release()
    }
  }

  fun refreshChat(): Unit = ensureRuntime().chat.refresh()

  internal fun chatSetMessageReaction(
    messageId: String,
    emoji: String,
    remove: Boolean,
  ) {
    runtimeRef.value?.chat?.setMessageReaction(messageId, emoji, remove)
  }

  fun refreshChatSessions(
    limit: Int? = null,
    archived: Boolean = false,
  ): Unit = ensureRuntime().chat.refreshSessions(limit = limit, archived = archived)

  internal suspend fun patchChatSession(patch: ChatSessionPatch): Boolean = ensureRuntime().chat.patchSession(patch)

  suspend fun deleteChatSession(
    key: String,
    ownerAgentId: String?,
  ) {
    val deleted = ensureRuntime().chat.deleteSession(key, ownerAgentId) ?: return
    deleted.gatewayId?.let { gatewayId ->
      clearChatComposerSession(
        gatewayStableId = gatewayId,
        agentId = deleted.agentId,
        sessionKey = deleted.sessionKey,
        mainSessionKey = deleted.mainSessionKey,
      )
    }
  }

  /** Remembers a custom session group locally so it renders as an empty section. */
  fun addChatSessionGroup(name: String) {
    val trimmed = name.trim()
    if (trimmed.isEmpty()) return
    prefs.setSessionCustomGroups(prefs.sessionCustomGroups.value + trimmed)
  }

  suspend fun renameChatSessionGroup(
    from: String,
    to: String,
    expectedGatewayStableId: String?,
  ) {
    if (activeGatewayStableId.value != expectedGatewayStableId) return
    val stored = prefs.sessionCustomGroups.value
    // Web semantics: replace a stored name in place, otherwise remember the new name.
    prefs.setSessionCustomGroups(if (from in stored) stored.map { if (it == from) to else it } else stored + to)
    ensureRuntime().chat.renameSessionGroup(from = from, to = to, expectedGatewayId = expectedGatewayStableId)
  }

  suspend fun deleteChatSessionGroup(
    group: String,
    expectedGatewayStableId: String?,
  ) {
    if (activeGatewayStableId.value != expectedGatewayStableId) return
    prefs.setSessionCustomGroups(prefs.sessionCustomGroups.value.filterNot { it == group })
    ensureRuntime().chat.dissolveSessionGroup(group, expectedGatewayId = expectedGatewayStableId)
  }

  suspend fun forkChatSession(
    parentKey: String,
    ownerAgentId: String? = null,
    fromLastCompleted: Boolean = false,
  ): String? = ensureRuntime().chat.forkSession(parentKey, ownerAgentId, fromLastCompleted)

  /** Adds quoted text after the draft of [owner] while that chat is still open. */
  internal fun addChatReference(
    owner: ChatComposerOwner,
    reference: String,
  ): Boolean {
    if (!isCurrentChatComposerOwner(owner)) return false
    val draft = chatComposerState.textDrafts[owner]
    chatComposerState.textDrafts[owner] = draft + (if (draft.isEmpty() || draft.endsWith("\n")) "" else "\n") + reference
    return true
  }

  internal suspend fun resetChatHistory(
    owner: ChatComposerOwner,
    selectionGeneration: Long,
    expectedSessionId: String,
  ): Boolean {
    if (!isCurrentChatSelection(owner, selectionGeneration)) return false
    return ensureRuntime().chat.resetSessionHistory(owner.sessionKey, expectedSessionId)
  }

  internal fun rewindChatAtEntry(
    entryId: String,
    owner: ChatComposerOwner,
    selectionGeneration: Long,
  ) {
    if (!isCurrentChatSelection(owner, selectionGeneration)) return
    val guard = chatComposerState.textDrafts.captureForRestore(owner)
    viewModelScope.launch {
      val result = ensureRuntime().rewindChatAtEntry(entryId) ?: return@launch
      chatComposerState.restoreSessionEditor(guard, result.editorText, result.editorAttachments)
    }
  }

  internal fun forkChatAtEntry(
    entryId: String,
    owner: ChatComposerOwner,
    selectionGeneration: Long,
  ) {
    if (!isCurrentChatSelection(owner, selectionGeneration)) return
    viewModelScope.launch {
      val result = ensureRuntime().forkChatAtEntry(entryId, owner, selectionGeneration) ?: return@launch
      chatComposerState.seedForkDraft(owner.copy(sessionKey = result.sessionKey), result.editorText, result.editorAttachments)
    }
  }

  internal fun trackChatSubagents(): Unit = ensureRuntime().chat.trackSubagents()

  internal suspend fun readChatSubagent(
    owner: ChatComposerOwner,
    sessionKey: String,
  ): ChatHistory = ensureRuntime().chat.readSubagentTranscript(owner, sessionKey)

  internal suspend fun stopChatSubagent(
    owner: ChatComposerOwner,
    child: ChatSubagent,
  ): Unit = ensureRuntime().chat.stopSubagent(owner, child)

  internal suspend fun describeChatOrigin(sessionKey: String): ChatSessionEntry? = ensureRuntime().chat.describeChatOrigin(sessionKey)

  suspend fun refreshChatSessionBranches(): Boolean = ensureRuntime().chat.refreshSessionBranches()

  suspend fun switchChatSessionBranch(leafEntryId: String): Boolean = ensureRuntime().switchChatSessionBranch(leafEntryId)

  internal fun isCurrentChatSelection(
    owner: ChatComposerOwner,
    selectionGeneration: Long,
  ): Boolean {
    val runtime = runtimeRef.value ?: return false
    return runtime.chat.selectionGeneration.value == selectionGeneration && currentChatComposerOwner() == owner
  }

  internal fun canSwitchChatSessionBranch(
    owner: ChatComposerOwner,
    selectionGeneration: Long,
  ): Boolean {
    val runtime = runtimeRef.value ?: return false
    return isCurrentChatSelection(owner, selectionGeneration) && runtime.chat.canSwitchSessionBranch(owner.sessionKey)
  }

  internal fun canSwitchChatSessionBranch(
    owner: ChatComposerOwner,
    selectionGeneration: Long,
    leafEntryId: String,
  ): Boolean {
    val runtime = runtimeRef.value ?: return false
    return canSwitchChatSessionBranch(owner, selectionGeneration) &&
      operatorScopesAllowAdmin(runtime.operatorScopes.value) &&
      !runtime.chat.sessionBranchesLoading.value &&
      runtime.chat.sessionBranches.value
        .any { it.leafEntryId == leafEntryId && !it.active }
  }

  /** Null once another chat or Gateway is open. */
  internal fun chatRequestLease(owner: ChatComposerOwner): GatewaySession.RequestLease? {
    if (!isCurrentChatComposerOwner(owner)) return null
    return runtimeRef.value?.captureChatRequestLease(owner.gatewayStableId ?: return null)
  }

  suspend fun loadSessionDiff(
    sessionKey: String,
    agentId: String?,
    expectedGatewayStableId: String,
  ): SessionDiffSnapshot = ensureRuntime().loadSessionDiff(sessionKey, agentId, expectedGatewayStableId)

  internal suspend fun readSessionPageAccess(
    sessionKey: String,
    agentId: String?,
  ): SessionPageAccess = ensureRuntime().readSessionPageAccess(sessionKey, agentId)

  internal suspend fun resolveSession(lookup: JsonObject): String? = ensureRuntime().resolveSession(lookup)

  suspend fun listWorkspaceFiles(
    path: String?,
    offset: Int? = null,
  ): GatewayWorkspaceListing = ensureRuntime().listWorkspaceFiles(path = path, offset = offset)

  suspend fun fetchWorkspaceFile(path: String): GatewayWorkspaceFile = ensureRuntime().fetchWorkspaceFile(path)

  fun setChatThinkingLevel(level: String): Unit = ensureRuntime().chat.setThinkingLevel(level)

  fun setChatSessionFastMode(
    sessionKey: String,
    enabled: Boolean,
    clearOverride: Boolean = false,
  ) {
    ensureRuntime().chat.setSessionFastMode(
      sessionKey = sessionKey,
      enabled = enabled,
      clearOverride = clearOverride,
    )
  }

  fun setChatSessionModel(
    sessionKey: String,
    modelRef: String?,
  ): Unit = ensureRuntime().chat.setSessionModel(sessionKey = sessionKey, modelRef = modelRef)

  fun setChatSessionPermissionMode(
    sessionKey: String,
    permissionMode: ChatPermissionMode?,
  ): Unit = ensureRuntime().chat.setSessionPermissionMode(sessionKey = sessionKey, permissionMode = permissionMode)

  internal suspend fun chatMentionCandidates(
    sessionKey: String,
    query: String,
  ): List<ChatMentionCandidate> = ensureRuntime().chat.loadMentionCandidates(sessionKey, query)

  internal fun setChatToolOverrides(
    sessionKey: String,
    update: (JsonObject?) -> JsonObject?,
  ): Unit = ensureRuntime().chat.updateSessionToolOverrides(sessionKey, update)

  private val chatConnectorsState = MutableStateFlow<ChatConnectorCatalog>(ChatConnectorCatalog.Loading)
  internal val chatConnectors: StateFlow<ChatConnectorCatalog> = chatConnectorsState.asStateFlow()
  private var chatConnectorsJob: Job? = null

  internal fun clearChatConnectors() {
    chatConnectorsJob?.cancel()
    chatConnectorsState.value = ChatConnectorCatalog.Loading
  }

  /** Reads connectors alone, so a failure here never holds files, drafts or sending. */
  internal fun refreshChatConnectors(sessionKey: String) {
    chatConnectorsJob?.cancel()
    chatConnectorsState.value = ChatConnectorCatalog.Loading
    chatConnectorsJob = viewModelScope.launch { chatConnectorsState.value = ensureRuntime().chat.loadSessionConnectors(sessionKey) }
  }

  fun resolveChatModelSignIn(provider: String): Unit = ensureRuntime().chat.resolveModelSignIn(provider)

  internal suspend fun loadChatContextReport(session: ChatSessionEntry): JsonObject? = ensureRuntime().chat.loadContextReport(session)

  internal suspend fun compactChatSession(sessionKey: String): ChatCompaction = ensureRuntime().chat.compactSession(sessionKey).also { if (it == ChatCompaction.Done) refreshChatSessions(limit = 100) }

  fun toggleModelFavorite(ref: String): Unit = prefs.toggleModelFavorite(ref)

  fun setChatPluginResultHidden(
    resultKey: String,
    hidden: Boolean,
  ): Unit = prefs.setChatPluginResultHidden(resultKey, hidden)

  fun toggleChatMessageSpeech(
    messageId: String,
    text: String,
  ): Unit = ensureRuntime().toggleMessageSpeech(messageId = messageId, text = text)

  fun stopChatMessageSpeech() {
    runtimeRef.value?.stopMessageSpeech()
  }

  internal fun homeSessionKey(): String? = runtimeRef.value?.chat?.homeSessionKey()

  fun switchChatSession(
    sessionKey: String,
    ownerAgentId: String? = null,
  ): Unit = ensureRuntime().switchChatSession(sessionKey, ownerAgentId)

  fun refreshSessionCatalog(agentId: String?): Unit = ensureRuntime().refreshSessionCatalog(agentId)

  fun loadMoreSessionCatalog(catalogId: String): Unit = ensureRuntime().loadMoreSessionCatalog(catalogId)

  fun continueSessionCatalogEntry(
    entry: SessionCatalogEntry,
    onCompleted: (Boolean) -> Unit = {},
  ) {
    viewModelScope.launch { onCompleted(ensureRuntime().continueSessionCatalogEntry(entry)) }
  }

  fun createSessionCatalogEntry(catalogId: String) {
    newChatReply = null
    viewModelScope.launch { ensureRuntime().createSessionCatalogEntry(catalogId) }
  }

  fun setSidebarPages(pageIds: List<String>): Unit = prefs.setSidebarPages(pageIds)

  /** Reads the authoritative flows at commit time so stale Compose callbacks cannot cross chats. */
  private fun currentChatComposerOwner(): ChatComposerOwner? {
    val runtime = runtimeRef.value ?: return null
    return resolveChatComposerOwner(
      gatewayStableId = activeGatewayStableId.value,
      gatewayDefaultAgentId = runtime.chat.sessionOwnerAgentId.value ?: runtime.gatewayDefaultAgentId.value,
      lastVerifiedOwner = runtime.chat.composerDefaultAgentOwner.value,
      sessionKey = runtime.chat.sessionKey.value,
      mainSessionKey = runtime.mainSessionKey.value,
    )
  }

  /** Captures a share before async runtime startup; later hello/alias resolution may migrate it. */
  private fun currentOrProvisionalChatComposerOwner(): ChatComposerOwner =
    currentChatComposerOwner()
      ?: resolveChatComposerOwner(
        gatewayStableId = activeGatewayStableId.value,
        gatewayDefaultAgentId = chatSessionOwnerAgentId.value ?: gatewayDefaultAgentId.value,
        lastVerifiedOwner = gatewayComposerDefaultAgentOwner.value,
        sessionKey = chatSessionKey.value,
        mainSessionKey = mainSessionKey.value,
      )

  internal fun captureChatShareOwner(): ChatComposerOwner = currentOrProvisionalChatComposerOwner()

  internal fun chatComposerAgentName(owner: ChatComposerOwner): String? {
    if (!isCurrentChatComposerOwner(owner)) return null
    // Read the current catalog with its owner, not a separately collected Compose snapshot.
    return owner.agentDisplayName(
      runtimeRef.value
        ?.gatewayAgents
        ?.value
        .orEmpty(),
    )
  }

  internal fun isCurrentChatComposerOwner(expected: ChatComposerOwner): Boolean =
    runtimeRef.value
      ?.gatewayConnectionHandoff
      ?.value
      ?.pending != true &&
      (
        (currentChatComposerOwner() ?: currentOrProvisionalChatComposerOwner()) == expected ||
          runtimeRef.value?.sideChats?.controllerFor(expected) != null
      )

  internal fun createProviderAuthController(owner: ChatComposerOwner): ProviderAuthController? {
    val runtime = ensureRuntime()
    if (!owner.routingVerified || !isCurrentChatComposerOwner(owner) || !runtime.operatorAdminScopeAvailable.value) return null
    val selectionGeneration = runtime.chat.selectionGeneration.value
    return runtime.createProviderAuthController(owner.gatewayStableId, owner.agentId) {
      runtimeRef.value === runtime && isCurrentChatSelection(owner, selectionGeneration) && runtime.operatorAdminScopeAvailable.value
    }
  }

  private val providerSettingsAuthState = MutableStateFlow<ProviderAuthController?>(null)
  internal val providerSettingsAuth: StateFlow<ProviderAuthController?> = providerSettingsAuthState.asStateFlow()

  internal fun openProviderSettingsAuth(): ProviderAuthController? {
    providerSettingsAuthState.value?.takeIf { it.usable }?.let { return it }
    closeProviderSettingsAuth()
    return createProviderAuthController().also { providerSettingsAuthState.value = it }
  }

  internal fun closeProviderSettingsAuth() {
    providerSettingsAuthState.value?.close()
    providerSettingsAuthState.value = null
  }

  internal fun createProviderAuthController(): ProviderAuthController? {
    val runtime = ensureRuntime()
    val gatewayStableId = activeGatewayStableId.value ?: return null
    return runtime.createSelectedAgentProviderAuthController(gatewayStableId) {
      runtimeRef.value === runtime && activeGatewayStableId.value == gatewayStableId && runtime.operatorAdminScopeAvailable.value
    }
  }

  internal fun resolveChatComposerOwnerAliases(
    to: ChatComposerOwner,
    mainSessionKey: String,
  ) {
    val (composerSources, operationSource) =
      synchronized(assistantAutoSendLock) {
        // The gate and operation owner must move together so finally releases the migrated key.
        val sources = chatComposerState.resolveAliases(to = to, mainSessionKey = mainSessionKey)
        val operationSource =
          assistantAutoSendOperation?.let { operation ->
            operation.owner.takeIf { source -> shouldMigrateComposerDraft(source, to, mainSessionKey) }?.also {
              operation.owner = to
            }
          }
        sources to operationSource
      }
    val pendingAutoSend = pendingAssistantAutoSendMutable.value
    val pendingAutoSendSource =
      pendingAutoSend
        ?.owner
        ?.takeIf { source -> shouldMigrateComposerDraft(source, to, mainSessionKey) }
    if (pendingAutoSendSource != null) {
      pendingAssistantAutoSendMutable.compareAndSet(pendingAutoSend, pendingAutoSend.copy(owner = to))
    }
    val sources = composerSources + listOfNotNull(pendingAutoSendSource, operationSource)
    sources.forEach { source -> chatShareDraftQueue.migrateOwner(from = source, to = to) }
  }

  /** The ViewModel owns attachment loading so Activity recreation cannot cancel an accepted picker result. */
  internal fun importChatComposerAttachments(
    owner: ChatComposerOwner,
    mediaAuthorizationId: String,
    mainSessionKey: String,
    sources: List<ChatAttachmentSource>,
    maxAttempts: Int = sources.size,
  ): Job? {
    val importId = chatComposerState.beginMediaImport(owner, mediaAuthorizationId, mainSessionKey)
    if (importId == null) {
      sources.forEach { it.release() }
      return null
    }
    return prepareChatAttachments(importId, sources, maxAttempts)
  }

  /** For files that arrive without a picker lease, such as a share already bound to this composer. */
  internal fun importChatComposerAttachments(
    owner: ChatComposerOwner,
    sources: List<ChatAttachmentSource>,
  ): Job = prepareChatAttachments(chatComposerState.beginImport(owner), sources, sources.size)

  internal fun importChatShare(
    owner: ChatComposerOwner,
    share: ChatShareDraft,
  ) {
    chatComposerState.textDrafts[owner] = mergeSharedChatText(share.text, chatComposerState.textDrafts[owner])
    chatComposerState.addShareReview(owner, share.skipped)
    if (share.attachments.isNotEmpty()) {
      importChatComposerAttachments(owner, share.attachments.map { sharedAttachmentSource(nodeApp.contentResolver, it) })
    }
  }

  internal fun retryChatComposerAttachment(id: String): Job? {
    val source = chatComposerState.retryPreparation(id) ?: return null
    return viewModelScope.launch(attachmentPreparation) { prepareChatAttachment(id, source) }
  }

  // Two readers keep one slow provider from holding the rest without buffering every file at once.
  private val attachmentPreparation = Dispatchers.IO.limitedParallelism(2)

  private fun prepareChatAttachments(
    importId: Long,
    sources: List<ChatAttachmentSource>,
    maxAttempts: Int,
  ): Job =
    viewModelScope.launch(Dispatchers.IO) {
      try {
        var unsupportedCount = 0
        var unreadableMetadataCount = 0
        val items = mutableListOf<Pair<PendingAttachment, ChatAttachmentSource>>()
        for (source in sources.take(maxAttempts)) {
          if (items.size == CHAT_COMPOSER_MAX_ATTACHMENTS) break
          ensureActive()
          val label =
            try {
              source.describe()
            } catch (_: AttachmentMetadataReadException) {
              unreadableMetadataCount += 1
              continue
            } catch (_: UnsupportedSharedAttachmentException) {
              unsupportedCount += 1
              continue
            } catch (err: CancellationException) {
              throw err
            } catch (_: Exception) {
              // Reading it decides; a provider that cannot name a file may still open it.
              null
            }
          items +=
            PendingAttachment(
              id = UUID.randomUUID().toString(),
              fileName = label?.fileName.orEmpty(),
              mimeType = label?.mimeType ?: "application/octet-stream",
              base64 = "",
              preparation = AttachmentPreparation.Preparing,
              declaredBytes = label?.bytes,
              previewUri = label?.previewUri,
            ) to source
        }
        ensureActive()
        (sources - items.mapTo(mutableSetOf()) { it.second }).forEach { it.release() }
        val staged = chatComposerState.stageImport(importId, items, sources.size - items.size, unsupportedCount, unreadableMetadataCount).toSet()
        for ((item, source) in items) {
          if (item.id in staged) launch(attachmentPreparation) { prepareChatAttachment(item.id, source) }
        }
      } catch (err: CancellationException) {
        chatComposerState.cancelMediaImport(importId)
        throw err
      }
    }

  private suspend fun prepareChatAttachment(
    id: String,
    source: ChatAttachmentSource,
  ) {
    try {
      chatComposerState.completePreparation(id, source.read())
    } catch (err: CancellationException) {
      throw err
    } catch (_: AttachmentMetadataReadException) {
      chatComposerState.rejectPreparation(id, ChatComposerAttachmentNotice.UnreadableMetadata)
    } catch (_: UnsupportedSharedAttachmentException) {
      chatComposerState.rejectPreparation(id, ChatComposerAttachmentNotice.UnsupportedType, SkippedAttachmentReason.UnsupportedType)
    } catch (_: AttachmentTooLargeException) {
      chatComposerState.rejectPreparation(id, ChatComposerAttachmentNotice.Attachment, SkippedAttachmentReason.TooLarge)
    } catch (_: SecurityException) {
      // The sender's access ended, so another attempt would be refused as well.
      chatComposerState.rejectPreparation(id, ChatComposerAttachmentNotice.Attachment, SkippedAttachmentReason.AccessEnded)
    } catch (_: Exception) {
      chatComposerState.failPreparation(id)
    }
  }

  internal fun refreshSystemAgentChat(): Unit = ensureRuntime().systemAgentChatController.refresh()

  internal fun clearSystemAgentChatInput(): Unit = ensureRuntime().systemAgentChatController.clearInputForBackground()

  internal fun setSystemAgentChatInput(value: String): Unit = ensureRuntime().systemAgentChatController.setInput(value)

  internal fun sendSystemAgentChatInput(): Unit = ensureRuntime().systemAgentChatController.sendInput()

  internal fun answerSystemAgentQuestion(
    messageId: String,
    optionLabel: String,
  ): Unit = ensureRuntime().systemAgentChatController.answerQuestion(messageId, optionLabel)

  internal fun skipSystemAgentQuestion(messageId: String): Unit = ensureRuntime().systemAgentChatController.skipQuestion(messageId)

  internal fun cancelSystemAgentPrivateAnswer(): Unit = ensureRuntime().systemAgentChatController.cancelPrivateAnswer()

  internal fun restartSystemAgentChat(): Unit = ensureRuntime().systemAgentChatController.restart()

  internal fun openSystemAgentChatHandoff() {
    val handoff = ensureRuntime().systemAgentChatController.openHandoff() ?: return
    handoff.agentId
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
      ?.let(::selectChatAgent)
    handleAssistantLaunch(AssistantLaunchRequest(source = "system-agent", prompt = null, autoSend = false))
  }

  internal fun changeNewChatAgent(agentId: String) {
    val from = currentChatComposerOwner() ?: return
    if (from.agentId == agentId || !ensureRuntime().changeNewChatAgent(agentId)) return
    val to = currentChatComposerOwner() ?: return
    chatComposerState.moveOwners(to) { it == from }
    chatShareDraftQueue.migrateOwner(from = from, to = to)
  }

  fun selectChatAgent(agentId: String): Unit = ensureRuntime().selectChatAgent(agentId)

  fun openAgentHome(agentId: String): Unit = ensureRuntime().selectChatAgent(agentId, openMain = true)

  suspend fun fetchChatSessionList(
    search: String?,
    archived: Boolean,
  ): List<ChatSessionEntry>? = ensureRuntime().chat.fetchSessionList(search = search, archived = archived)

  internal suspend fun searchChatMessages(query: String): List<ChatMessageHit>? = ensureRuntime().chat.searchMessages(query)

  internal fun openChatMessage(hit: ChatMessageHit): Unit = ensureRuntime().chat.openMessage(hit)

  internal fun clearChatMessageTarget() {
    runtimeRef.value?.chat?.clearMessageTarget()
  }

  fun abortChat(): Unit = ensureRuntime().chat.abort()

  private var newChatReply: ChatReplyTarget? = null

  internal fun cancelNewChatFocus() {
    newChatReply = null
    runtimeRef.value?.chat?.cancelNewChatFocus()
  }

  internal fun takeNewChatFocus(
    owner: ChatComposerOwner,
    generation: Long,
  ): Boolean {
    if (!isCurrentChatSelection(owner, generation) || runtimeRef.value?.chat?.takeNewChatFocus(generation) != true) return false
    newChatReply?.let { chatComposerState.replies[owner] = it }
    newChatReply = null
    return true
  }

  fun startNewChat(worktree: Boolean = false): Boolean {
    newChatReply = null
    return ensureRuntime().startNewChat(worktree = worktree)
  }

  /** Opens a chat with the passage waiting in its draft. Nothing is sent, and this chat keeps its own draft. */
  internal fun replyInNewChat(target: ChatReplyTarget) {
    if (startNewChat()) newChatReply = target
  }

  internal fun startNewChatWithDraft(
    text: String,
    onFailed: () -> Unit,
  ) {
    viewModelScope.launch {
      var selected = false
      ensureRuntime().startNewChatAwait {
        selected = true
        setChatDraft(ChatDraft(text = text, placement = ChatDraftPlacement.AfterExisting, owner = currentOrProvisionalChatComposerOwner()))
        _requestedHomeDestination.value = HomeDestination.Chat
      }
      if (!selected) onFailed()
    }
  }

  fun refreshChatCommands(): Unit = ensureRuntime().chat.refreshCommands()

  fun retryChatOutboxCommand(
    id: String,
    text: String? = null,
  ): Unit = ensureRuntime().chat.retryOutboxCommand(id, text)

  internal suspend fun checkChatDelivery(id: String): ChatDeliveryCheck = ensureRuntime().chat.checkDelivery(id)

  internal fun stopChatUpload(id: String): Unit = ensureRuntime().chat.stopUpload(id)

  fun deleteChatOutboxCommand(id: String): Unit = ensureRuntime().chat.deleteOutboxCommand(id)

  internal suspend fun editQueuedChatMessage(
    id: String,
    text: String,
  ): Boolean = ensureRuntime().chat.editQueuedMessage(id, text)

  internal suspend fun discardQueuedChatMessage(id: String): Boolean = ensureRuntime().chat.discardQueuedMessage(id)

  fun updateChatQuestionDraft(
    prompt: ChatQuestionPrompt,
    update: (ChatQuestionDraft) -> ChatQuestionDraft,
  ) = ensureRuntime().chat.updateQuestionDraft(prompt, update)

  fun resolveChatQuestion(
    prompt: ChatQuestionPrompt,
    answers: Map<String, List<String>>,
  ): Unit = ensureRuntime().chat.resolveQuestion(prompt, answers)

  fun canRestartChatWorkspace(): Boolean = runtimeRef.value?.chat?.canRestartWorkspace() == true

  fun restartChatWorkspace(): Unit = ensureRuntime().chat.restartWorkspace()

  fun dismissChatWorkspaceStart(sessionId: String): Unit = ensureRuntime().chat.dismissWorkspaceStart(sessionId)

  /** Hides the warning only. The conflict stays in its turn. */
  fun dismissWorkspaceConflict(stagedResultRef: String): Unit = _dismissedWorkspaceConflicts.update { it + stagedResultRef }

  fun canResolveChatSuggestions(): Boolean = runtimeRef.value?.chat?.advertises("session.suggestions.resolve") == true

  fun showChatSuggestions() {
    runtimeRef.value?.chat?.showSuggestions()
  }

  /** An edited suggestion joins the draft of the chat it was made in and is never sent for the person. */
  internal fun resolveChatSuggestion(
    suggestion: ChatSuggestion,
    resolution: ChatSuggestionResolution,
    owner: ChatComposerOwner,
  ) = ensureRuntime().chat.resolveSuggestion(suggestion, resolution) { accepted ->
    if (resolution == ChatSuggestionResolution.Edit) setChatDraft(ChatDraft(text = accepted.text, placement = ChatDraftPlacement.AfterExisting, owner = owner))
  }

  suspend fun addChatSuggestion(text: String): Boolean = ensureRuntime().chat.addSuggestion(text)

  fun canChangeChatGoal(delete: Boolean): Boolean = runtimeRef.value?.chat?.advertises(if (delete) "sessions.goal.clear" else "sessions.goal.update") == true

  fun changeChatGoal(
    goalId: String,
    action: ChatGoalAction,
  ): Unit = ensureRuntime().chat.changeGoal(goalId, action)

  fun checkChatGoalChange(): Unit = ensureRuntime().chat.checkGoalChange()

  fun dismissChatGoalChange(sessionId: String): Unit = ensureRuntime().chat.goalChanges.dismiss(sessionId)

  fun canChangeChatProgressCard(method: String): Boolean = runtimeRef.value?.chat?.advertises(method) == true

  fun setChatTaskProgressVisible(value: Boolean): Unit = prefs.setChatTaskProgressVisible(value)

  fun refreshChatProgressCard(): Unit = ensureRuntime().chat.requestProgressCardRefresh()

  fun clearSavedChatProgressCard(card: ChatProgressCard): Unit = ensureRuntime().chat.clearSavedProgressCard(card)

  fun skipChatQuestion(prompt: ChatQuestionPrompt): Unit = ensureRuntime().chat.skipQuestion(prompt)

  /** Admission outlives the composing Activity; accepted payloads clear by owner and snapshot. */
  internal fun beginChatComposerSend(
    owner: ChatComposerOwner,
    thinking: String,
    followUpMode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
  ): ChatComposerSendStartResult {
    if (!isCurrentChatComposerOwner(owner)) return ChatComposerSendStartResult.Unavailable
    val start = chatComposerState.beginSend(owner)
    val request = start.request ?: return start.result
    dispatchChatComposerSend(request, thinking, followUpMode)
    return ChatComposerSendStartResult.Started
  }

  internal fun sendChatVoiceNote(
    owner: ChatComposerOwner,
    mediaAuthorizationId: String,
    recording: PendingAttachment,
    thinking: String,
  ): Boolean {
    val request = chatComposerState.beginVoiceNoteSend(owner, mediaAuthorizationId, recording) ?: return false
    dispatchChatComposerSend(request, thinking)
    return true
  }

  private fun dispatchChatComposerSend(
    request: ChatComposerSendRequest,
    thinking: String,
    followUpMode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
  ) {
    val outgoing = request.attachments.map(PendingAttachment::toOutgoingAttachment)
    viewModelScope.launch {
      var accepted: Boolean? = null
      try {
        accepted =
          runCatchingCancellable {
            ensureRuntime().sendChatForOwnerAwaitAcceptance(
              owner = request.owner,
              message = request.message,
              thinking = thinking,
              attachments = outgoing,
              mentions = request.mentions,
              idempotencyKey = request.commandId,
              followUpMode = followUpMode,
              replyToId = request.reply?.replyToId,
              onSaved = { chatComposerState.completeSend(request, accepted = true) },
            )
          }.getOrDefault(false)
      } finally {
        chatComposerState.completeSend(request, accepted)
      }
    }
  }

  internal fun acknowledgeChatComposerSendAdmission(
    owner: ChatComposerOwner,
    id: String,
  ) {
    chatComposerState.acknowledgeSendAdmission(owner, id)
  }
}
