package ai.openclaw.app

import ai.openclaw.app.chat.AndroidClientDatabases
import ai.openclaw.app.chat.ChatAgentSessionSelectionOwner
import ai.openclaw.app.chat.ChatCacheScope
import ai.openclaw.app.chat.ChatCommandOutbox
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.chat.ChatHumanMention
import ai.openclaw.app.chat.ChatPullRequests
import ai.openclaw.app.chat.ChatReactionAccess
import ai.openclaw.app.chat.ChatSessionDeletion
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionMessageSubscription
import ai.openclaw.app.chat.ChatSessionPeople
import ai.openclaw.app.chat.ChatTranscriptCache
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.ChatWidgetSurfaceUrls
import ai.openclaw.app.chat.ChatWidgetUrlResolver
import ai.openclaw.app.chat.MainSessionBinding
import ai.openclaw.app.chat.MessageSpeechClient
import ai.openclaw.app.chat.MessageSpeechController
import ai.openclaw.app.chat.MessageSpeechState
import ai.openclaw.app.chat.OutgoingAttachment
import ai.openclaw.app.chat.PERSONAL_SESSION_PINS_CAPABILITY
import ai.openclaw.app.chat.SESSION_UNREAD_ACK_CAPABILITY
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.chat.SessionDiffSnapshot
import ai.openclaw.app.chat.SessionForkResult
import ai.openclaw.app.chat.SessionRewindResult
import ai.openclaw.app.chat.SideChats
import ai.openclaw.app.gateway.DeviceAuthEntry
import ai.openclaw.app.gateway.DeviceAuthStore
import ai.openclaw.app.gateway.DeviceIdentityStore
import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GATEWAY_CONNECT_TIMEOUT_MS
import ai.openclaw.app.gateway.GatewayConnectOptions
import ai.openclaw.app.gateway.GatewayDiscovery
import ai.openclaw.app.gateway.GatewayEndpoint
import ai.openclaw.app.gateway.GatewayEvent
import ai.openclaw.app.gateway.GatewayHelloSummary
import ai.openclaw.app.gateway.GatewayIngressAuthorization
import ai.openclaw.app.gateway.GatewayMethod
import ai.openclaw.app.gateway.GatewayProxyCredentials
import ai.openclaw.app.gateway.GatewayProxySaveResult
import ai.openclaw.app.gateway.GatewayRealtimeOfferTransportUnavailable
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.gateway.GatewayRegistryEntryKind
import ai.openclaw.app.gateway.GatewayRequestDefinitiveFailure
import ai.openclaw.app.gateway.GatewayRequestNotEnqueued
import ai.openclaw.app.gateway.GatewayRequestOutcomeUnknown
import ai.openclaw.app.gateway.GatewayRequestRejected
import ai.openclaw.app.gateway.GatewaySession
import ai.openclaw.app.gateway.GatewayTlsParams
import ai.openclaw.app.gateway.GatewayTlsProbeFailure
import ai.openclaw.app.gateway.GatewayTlsProbeResult
import ai.openclaw.app.gateway.GatewayTlsProbeRunner
import ai.openclaw.app.gateway.GatewayTlsTrustDecision
import ai.openclaw.app.gateway.GatewayUpdateAvailableSummary
import ai.openclaw.app.gateway.InvokeResult
import ai.openclaw.app.gateway.NativeControlUiCredential
import ai.openclaw.app.gateway.NetworkMonitor
import ai.openclaw.app.gateway.NodeEventSendOutcome
import ai.openclaw.app.gateway.ReverseProxyBrowserSessions
import ai.openclaw.app.gateway.browserOrigin
import ai.openclaw.app.gateway.browserSessionOrigin
import ai.openclaw.app.gateway.buildNativeControlUiConnectAuth
import ai.openclaw.app.gateway.decideGatewayTlsTrust
import ai.openclaw.app.gateway.formatGatewayAuthority
import ai.openclaw.app.gateway.gatewayNetworkConnectError
import ai.openclaw.app.gateway.gatewayProxyDestination
import ai.openclaw.app.gateway.gatewayReconnectDelayMs
import ai.openclaw.app.gateway.gatewaySetupTlsMismatchError
import ai.openclaw.app.gateway.isGatewayTlsSystemTrustCandidate
import ai.openclaw.app.gateway.isTailscaleGatewayHost
import ai.openclaw.app.gateway.normalizeGatewayApprovalRequestId
import ai.openclaw.app.gateway.normalizeGatewayTlsFingerprintInput
import ai.openclaw.app.gateway.parseChatSendAck
import ai.openclaw.app.gateway.parseGatewayUpdateAvailableSummary
import ai.openclaw.app.gateway.probeGatewayTlsFingerprint
import ai.openclaw.app.gateway.resolveGatewayAllowsEmbedScripts
import ai.openclaw.app.gateway.resolveGatewayMediaBasePath
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.i18n.resolveOptionalNativeText
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.node.CalendarHandler
import ai.openclaw.app.node.CallLogHandler
import ai.openclaw.app.node.CameraCaptureManager
import ai.openclaw.app.node.CameraHandler
import ai.openclaw.app.node.ConnectionManager
import ai.openclaw.app.node.ContactsHandler
import ai.openclaw.app.node.DebugHandler
import ai.openclaw.app.node.DeviceHandler
import ai.openclaw.app.node.DeviceNotificationListenerService
import ai.openclaw.app.node.InvokeDispatcher
import ai.openclaw.app.node.LocationCaptureManager
import ai.openclaw.app.node.LocationHandler
import ai.openclaw.app.node.MobileUiHandler
import ai.openclaw.app.node.MotionHandler
import ai.openclaw.app.node.NodeHostStatsReporter
import ai.openclaw.app.node.NodePresenceAliveBeacon
import ai.openclaw.app.node.NotificationsHandler
import ai.openclaw.app.node.PhotosHandler
import ai.openclaw.app.node.SmsHandler
import ai.openclaw.app.node.SmsManager
import ai.openclaw.app.node.SystemHandler
import ai.openclaw.app.node.TalkHandler
import ai.openclaw.app.node.invokeErrorFromThrowable
import ai.openclaw.app.node.parseJsonParamsObject
import ai.openclaw.app.node.readAndroidPermissionSnapshot
import ai.openclaw.app.node.resolveGatewayAccentArgb
import ai.openclaw.app.node.resolveGatewayThemeFamily
import ai.openclaw.app.node.resolveGatewayThemeMode
import ai.openclaw.app.node.resolveProfileAccentArgb
import ai.openclaw.app.systemagent.SystemAgentChatController
import ai.openclaw.app.systemagent.SystemAgentGatewayAccess
import ai.openclaw.app.voice.AndroidOnDeviceVoiceWakeRecognizer
import ai.openclaw.app.voice.GatewayTranscriptionSession
import ai.openclaw.app.voice.MicCaptureManager
import ai.openclaw.app.voice.PreviewVoiceWakeRecognizer
import ai.openclaw.app.voice.SystemSpeechSpeaker
import ai.openclaw.app.voice.TalkAudioPlayer
import ai.openclaw.app.voice.TalkChime
import ai.openclaw.app.voice.TalkChimePlayer
import ai.openclaw.app.voice.TalkFailureNotice
import ai.openclaw.app.voice.TalkModeManager
import ai.openclaw.app.voice.TalkPresentation
import ai.openclaw.app.voice.TalkPttOnceStart
import ai.openclaw.app.voice.TalkPttStopPayload
import ai.openclaw.app.voice.VoiceConversationRole
import ai.openclaw.app.voice.VoiceWakeManager
import ai.openclaw.app.voice.VoiceWakeMatch
import ai.openclaw.app.voice.VoiceWakePreferences
import ai.openclaw.app.voice.VoiceWakeSuppressionReason
import ai.openclaw.app.voice.VoiceWakeWordsSave
import ai.openclaw.app.wear.WearProxyBridge
import ai.openclaw.app.wear.WearProxyController
import ai.openclaw.app.wear.WearProxyGatewayException
import ai.openclaw.app.wear.WearRealtimeAttemptOwner
import ai.openclaw.app.wear.WearRealtimeTalkController
import ai.openclaw.app.wear.projectWearAgentPulse
import ai.openclaw.app.wear.projectWearFullReply
import ai.openclaw.app.wear.wearConnectionFailure
import ai.openclaw.wear.shared.WearConnectionFailure
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearReplyText
import ai.openclaw.wear.shared.WearReplyTextPage
import ai.openclaw.wear.shared.WearReplyTextStatus
import ai.openclaw.wear.shared.isWearNotificationReplyTerminal
import ai.openclaw.wear.shared.wearSha256Hex
import android.Manifest
import android.content.Context
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.widget.Toast
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.consumeAsFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

private const val LEGACY_METADATA_REFRESH_INTERVAL_MS = 30_000L
private const val MAX_PENDING_NOTIFICATION_EVENTS = 128
private const val NODE_APPROVAL_COMMAND_FRESH_MS = 30_000L
private const val CRON_RUN_TRACKING_POLL_MS = 2_000L
private const val MIC_LIVE_TEXT_WAIT_MS = 1_000L
private const val CRON_JOBS_PAGE_SIZE = 200
private const val CRON_RUNS_PAGE_SIZE = 20
private const val USAGE_REPORT_TIMEOUT_MS = 60_000L
private const val CRON_JOBS_MAX_PAGES = 100
private const val CRON_JOBS_MAX_COUNT = CRON_JOBS_PAGE_SIZE * CRON_JOBS_MAX_PAGES
private const val USAGE_INCOMPLETE_RETRY_DELAY_MS = 5_000L
private const val USAGE_INCOMPLETE_RETRY_LIMIT = 3
private const val SKILL_READBACK_DELAY_MS = 400L
private const val SKILL_READBACK_LIMIT = 6
private const val OperatorAdminScope = "operator.admin"
private const val OperatorPairingScope = "operator.pairing"
private const val OperatorReadScope = "operator.read"
private const val OperatorWriteScope = "operator.write"

private data class GatewayAppearancePreferences(
  val profileId: String?,
  val family: AppearanceThemeFamily?,
  val mode: AppearanceThemeMode?,
  val accentArgb: Long?,
)

private sealed interface GatewayAppearancePreferencesRead {
  data class Available(
    val preferences: GatewayAppearancePreferences,
  ) : GatewayAppearancePreferencesRead

  data object NoDurableIdentity : GatewayAppearancePreferencesRead

  data object Unsupported : GatewayAppearancePreferencesRead

  data object Unavailable : GatewayAppearancePreferencesRead
}

private fun GatewayRequestRejected.isUnsupportedGatewayMethod(method: String): Boolean {
  val code = gatewayError.code.trim().uppercase()
  if (code == "METHOD_NOT_FOUND" || code == "UNSUPPORTED_METHOD" || code == "NOT_IMPLEMENTED") {
    return true
  }
  if (code != "INVALID_REQUEST") return false
  val message = gatewayError.message.trim().lowercase()
  if (!message.contains(method.lowercase())) return false
  return message.contains("unknown method") ||
    message.contains("method not found") ||
    message.contains("unsupported method") ||
    message.contains("method is not supported")
}

private data class GatewayAppearanceScopeOwner(
  val scope: AppearancePreferenceScope,
  val generation: Long,
  val lease: GatewaySession.RequestLease,
  val deviceLocal: Boolean,
)

private val appearancePreferenceKeys = setOf("ui.theme", "ui.themeMode", "ui.accent")

private data class SessionCatalogProgressOwner(
  val progressId: String,
  val agentId: String?,
)

internal const val WEAR_AGENT_PULSE_PHONE_BUDGET_MILLIS = 8_000L

internal suspend fun <T> readWearAgentPulseComponent(
  budgetMillis: Long,
  read: suspend () -> T,
): T? =
  try {
    withTimeoutOrNull(budgetMillis) { read() }
  } catch (err: CancellationException) {
    throw err
  } catch (_: Throwable) {
    null
  }

private fun execApprovalOutcomeUnknownMessage(): String = nativeText("Resolution outcome unknown. Actions stay disabled until the Gateway record is verified.").source

private fun execApprovalStillPendingMessage(): String = nativeText("The Gateway still shows this approval as pending. Review it before trying again.").source

private fun execApprovalLoadDetailsFailureMessage(): String = nativeText("Could not load approval details. Refresh and try again.").source

private fun execApprovalLoadFailureMessage(): String = nativeText("Could not load approvals.").source

private fun execApprovalResolveFailureMessage(): String = nativeText("Could not resolve approval. Refresh and try again.").source

internal suspend fun startWearRealtimeTalkWhileCurrent(
  owner: WearRealtimeAttemptOwner,
  isCurrent: suspend (WearRealtimeAttemptOwner) -> Boolean,
  start: suspend (onSessionActivated: () -> Unit) -> Boolean,
  stop: suspend (WearRealtimeAttemptOwner) -> Unit,
): Boolean {
  if (!isCurrent(owner)) return false
  var relayStarted = false
  var committed = false
  try {
    val startReturned =
      start {
        // The controller invokes this synchronously at activation, before a
        // canceled caller can lose the successful suspend result.
        relayStarted = true
      }
    if (!startReturned || !isCurrent(owner)) return false
    committed = true
    return true
  } finally {
    // Relay creation suspends outside the channel registry. Never leave a late
    // session alive when replacement or cancellation wins before commit.
    if (relayStarted && !committed) {
      withContext(NonCancellable) {
        stop(owner)
      }
    }
  }
}

private class ExecApprovalWriteOutcomeUnknown : IllegalStateException("approval resolve response was not authoritative")

private class GatewayApprovalRpcUnavailable : IllegalStateException("Gateway approval RPC catalog is inconsistent")

data class GatewayDevicePairingCapabilities(
  val canList: Boolean = false,
  val canApprove: Boolean = false,
  val canReject: Boolean = false,
  val canRemove: Boolean = false,
) {
  val canManage: Boolean
    get() = canList && (canApprove || canReject || canRemove)

  internal fun supports(action: GatewayDevicePairingAction): Boolean =
    canList &&
      when (action) {
        GatewayDevicePairingAction.Approve -> canApprove
        GatewayDevicePairingAction.Reject -> canReject
        GatewayDevicePairingAction.Remove -> canRemove
      }
}

internal fun selectGatewayDevicePairingCapabilities(
  methods: Set<String>,
  scopes: List<String>,
): GatewayDevicePairingCapabilities {
  // Extending the limited mobile bootstrap profile with pairing is a gateway-side
  // product decision; this UI only reflects hello-granted scopes and methods.
  val hasPairingScope = scopes.any { it == OperatorPairingScope || it == OperatorAdminScope }
  if (!hasPairingScope) return GatewayDevicePairingCapabilities()
  val hasAdminScope = OperatorAdminScope in scopes
  return GatewayDevicePairingCapabilities(
    canList = "device.pair.list" in methods,
    canApprove = "device.pair.approve" in methods,
    canReject = "device.pair.reject" in methods,
    canRemove = hasAdminScope && "device.pair.remove" in methods,
  )
}

internal fun operatorScopesAllowRead(scopes: Collection<String>): Boolean =
  scopes.any { scope ->
    scope == OperatorReadScope || scope == OperatorWriteScope || scope == OperatorAdminScope
  }

internal fun operatorScopesAllowWrite(scopes: Collection<String>): Boolean = scopes.any { scope -> scope == OperatorWriteScope || scope == OperatorAdminScope }

internal fun operatorScopesAllowAdmin(scopes: Collection<String>): Boolean = OperatorAdminScope in scopes

internal sealed interface PersonalSessionPinAccess {
  data object Unsupported : PersonalSessionPinAccess

  data object ReadOnly : PersonalSessionPinAccess

  data class Verified(
    val ownSessionsOnly: Boolean,
    val savedKeys: Set<String> = emptySet(),
  ) : PersonalSessionPinAccess

  fun canEdit(sharingRole: String?): Boolean = this is Verified && (!ownSessionsOnly || sharingRole == "owner")
}

internal fun sessionCatalogAvailableFor(
  methods: Set<String>,
  scopes: Collection<String>,
): Boolean = GatewayMethod.SessionsCatalogList.rawValue in methods && operatorScopesAllowRead(scopes)

/**
 * Mirrors the gateway's non-admin approval checks for the requested access set.
 * See src/gateway/server-methods/devices.ts:268-331 and src/infra/device-pairing.ts:854-873.
 */
internal fun canApproveGatewayDevicePairing(
  capabilities: GatewayDevicePairingCapabilities,
  callerScopes: List<String>,
  pending: GatewayPendingDeviceSummary,
): Boolean {
  if (!capabilities.supports(GatewayDevicePairingAction.Approve)) return false
  val roles =
    pending.roles
      .map(String::trim)
      .filter(String::isNotEmpty)
      .toSet()
  val scopes =
    pending.scopes
      .map(String::trim)
      .filter(String::isNotEmpty)
      .toSet()
  if (scopes.any { scope -> roles.none { role -> scope.startsWith("$role.") } }) return false

  val grantedScopes = callerScopes.map(String::trim).filter(String::isNotEmpty).toSet()
  if (OperatorAdminScope in grantedScopes) return true
  if (roles.any { it != "operator" }) return false
  return scopes.all { scope ->
    when (scope) {
      OperatorReadScope -> OperatorReadScope in grantedScopes || OperatorWriteScope in grantedScopes
      else -> scope in grantedScopes
    }
  }
}

enum class GatewayDevicePairingAction(
  internal val method: String,
  internal val idKey: String,
) {
  Approve("device.pair.approve", "requestId"),
  Reject("device.pair.reject", "requestId"),
  Remove("device.pair.remove", "deviceId"),
}

data class GatewayDevicePairingMutation(
  val action: GatewayDevicePairingAction,
  val targetId: String,
)

internal fun verifyGatewayDevicePairingMutation(
  mutation: GatewayDevicePairingMutation,
  expectedDeviceId: String,
  mutationAccepted: Boolean,
  pending: List<GatewayPendingDeviceSummary>,
  paired: List<GatewayPairedDeviceSummary>,
): Boolean =
  mutationAccepted &&
    when (mutation.action) {
      GatewayDevicePairingAction.Approve, GatewayDevicePairingAction.Reject -> {
        pending.none { it.requestId == mutation.targetId } &&
          (mutation.action != GatewayDevicePairingAction.Approve || paired.any { it.deviceId == expectedDeviceId })
      }

      GatewayDevicePairingAction.Remove -> {
        paired.none { it.deviceId == mutation.targetId }
      }
    }

internal fun buildGatewayDevicePairingMutationParams(mutation: GatewayDevicePairingMutation): JsonObject = buildJsonObject { put(mutation.action.idKey, JsonPrimitive(mutation.targetId)) }

internal data class PendingNotificationNodeEvent(
  val event: String,
  val payloadJson: String?,
  val gatewayId: String? = null,
)

private data class QueuedNotificationNodeEvent(
  val generation: Long,
  val event: PendingNotificationNodeEvent,
)

internal class NotificationNodeEventOutbox(
  private val capacity: Int = MAX_PENDING_NOTIFICATION_EVENTS,
  private val isAuthorized: (PendingNotificationNodeEvent) -> Boolean = { true },
  private val isConnected: () -> Boolean = { true },
  private val deliveryIntervalMs: () -> Long = { 0L },
  private val nowEpochMs: () -> Long = System::currentTimeMillis,
  private val sleep: suspend (Long) -> Unit = { delay(it) },
  private val invalidateConnection: () -> Unit = {},
  private val send: suspend (PendingNotificationNodeEvent) -> NodeEventSendOutcome,
) {
  private val stateLock = Any()
  private val generation = AtomicLong()
  private val lastDeliveryAtMs = AtomicLong(-1L)
  private val pending = ArrayDeque<QueuedNotificationNodeEvent>(capacity)
  private val wakeDelivery = Channel<Unit>(Channel.CONFLATED)
  private var inFlight: QueuedNotificationNodeEvent? = null

  init {
    require(capacity > 0) { "capacity must be positive" }
  }

  fun enqueue(event: PendingNotificationNodeEvent) {
    synchronized(stateLock) {
      if (pending.size == capacity) pending.removeFirst()
      pending.addLast(QueuedNotificationNodeEvent(generation = generation.get(), event = event))
    }
    wakeDelivery.trySend(Unit)
  }

  fun clear() {
    synchronized(stateLock) {
      clearLocked()
    }
    wakeDelivery.trySend(Unit)
  }

  fun <T> updatePolicy(update: () -> T): T {
    val result =
      synchronized(stateLock) {
        // Admission checks share this lock, so the new policy is visible before the next generation.
        update().also { clearLocked() }
      }
    wakeDelivery.trySend(Unit)
    return result
  }

  fun onConnected() {
    wakeDelivery.trySend(Unit)
  }

  suspend fun deliver() {
    while (true) {
      wakeDelivery.receive()
      while (true) {
        val queued = synchronized(stateLock) { pending.firstOrNull() } ?: break
        if (queued.generation != generation.get() || !isAuthorized(queued.event)) {
          synchronized(stateLock) {
            if (pending.firstOrNull() === queued) pending.removeFirst()
          }
          continue
        }
        if (!isConnected()) break
        if (!awaitDeliverySlot(queued)) continue
        val admitted =
          synchronized(stateLock) {
            if (
              pending.firstOrNull() !== queued ||
              queued.generation != generation.get() ||
              !isAuthorized(queued.event) ||
              !isConnected()
            ) {
              return@synchronized false
            }
            pending.removeFirst()
            inFlight = queued
            true
          }
        if (!admitted) continue

        val outcome = send(queued.event)
        synchronized(stateLock) {
          if (inFlight === queued) inFlight = null
          if (queued.generation == generation.get() && isAuthorized(queued.event)) {
            when (outcome) {
              NodeEventSendOutcome.DISCONNECTED -> {
                // This outcome is rejected before send, so it is safe to retain for reconnect.
                if (pending.size == capacity) pending.removeLast()
                pending.addFirst(queued)
              }

              // Ambiguous failures may have reached the gateway: do not retry, but charge their rate slot.
              NodeEventSendOutcome.COMPLETED, NodeEventSendOutcome.FAILED -> {
                lastDeliveryAtMs.set(nowEpochMs())
              }
            }
          }
        }
        if (outcome == NodeEventSendOutcome.DISCONNECTED) break
      }
    }
  }

  private suspend fun awaitDeliverySlot(queued: QueuedNotificationNodeEvent): Boolean {
    while (queued.generation == generation.get() && isAuthorized(queued.event)) {
      val lastDelivery = lastDeliveryAtMs.get()
      if (lastDelivery < 0L) return true
      val waitMs = lastDelivery + deliveryIntervalMs().coerceAtLeast(0L) - nowEpochMs()
      if (waitMs <= 0L) return true
      // Short slices make policy/gateway invalidation responsive without charging stale quota.
      sleep(minOf(waitMs, 250L))
    }
    return false
  }

  private fun clearLocked() {
    // Only an admitted RPC needs transport invalidation; queued payloads have no socket side effect.
    if (inFlight?.generation == generation.get()) invalidateConnection()
    generation.incrementAndGet()
    lastDeliveryAtMs.set(-1L)
    pending.clear()
  }
}

/** Distinguishes a stalled TLS probe from a WebSocket connect timeout; only the former can offer manual pin entry. */
internal const val GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON = "tls-handshake-timeout"

data class GatewayConnectionProblem(
  val code: String?,
  val message: String,
  val reason: String?,
  val requestId: String?,
  val recommendedNextStep: String?,
  val pauseReconnect: Boolean,
  val retryable: Boolean,
  val clientMinProtocol: Int? = null,
  val clientMaxProtocol: Int? = null,
  val expectedProtocol: Int? = null,
  val minimumProbeProtocol: Int? = null,
  val isTailscaleRoute: Boolean = false,
) {
  val isNetworkFailure: Boolean = code == "NETWORK_UNREACHABLE"
  val isPairingRequired: Boolean = code == "PAIRING_REQUIRED"
  val requiresVerifiedSignIn: Boolean =
    code == "AUTH_VERIFIED_USER_REQUIRED" ||
      (code == "AUTH_UNAUTHORIZED" && reason == "trusted_proxy_user_missing")
  val canAutoRetry: Boolean =
    isPairingRequired &&
      (
        retryable ||
          !pauseReconnect ||
          recommendedNextStep == "wait_then_retry"
      )
}

data class GatewayConnectionDisplay(
  val isConnected: Boolean,
  val statusText: String,
  val problem: GatewayConnectionProblem?,
  val targetStableId: String? = null,
  val nodeConnected: Boolean = false,
)

private const val GATEWAY_STATUS_OFFLINE = "Offline"
private const val GATEWAY_STATUS_CONNECTED = "Connected"
private const val GATEWAY_STATUS_NODE_OFFLINE = "Connected (node offline)"
private const val GATEWAY_STATUS_OPERATOR_OFFLINE = "Connected (operator offline)"

private fun gatewayOperatorConnectionState(operator: String): String = "Connected (operator: $operator)"

private val gatewayTlsUnavailableText = nativeText("Failed: no secure gateway endpoint was detected. Enable gateway TLS or Tailscale Serve, or use a trusted private LAN address with Unencrypted selected.")
private val gatewayTlsTimeoutText = nativeText("Failed: secure endpoint reached, but TLS fingerprint verification timed out. Check Tailscale Serve or gateway TLS and retry.")
private val gatewayTlsUnreachableText = nativeText("Failed: couldn't reach the secure gateway endpoint for this host.")

private val gatewayStatusDisplayTexts =
  listOf(
    nativeText("Offline"),
    nativeText("Connected"),
    nativeText("Connected (node offline)"),
    nativeText("Connected (operator offline)"),
    nativeText("Connecting…"),
    nativeText("Reconnecting…"),
    nativeText("Gateway connection timed out. Check your network and that the Gateway is running, then retry."),
    nativeText("Could not reach the Gateway. Check your network and that the Gateway is running, then retry."),
    nativeText("The previous network request is still stopping. Check your connection, then retry."),
    gatewayTlsUnavailableText,
    gatewayTlsTimeoutText,
    gatewayTlsUnreachableText,
  ).associateBy(NativeText.Resource::source)

internal fun gatewayConnectionStatusForDisplay(statusText: String): String {
  val status = statusText.trim()
  gatewayStatusDisplayTexts[status.ifEmpty { GATEWAY_STATUS_OFFLINE }]?.let { return it.resolveNativeText() }
  return if (status.startsWith("Connected (operator: ") && status.endsWith(")")) {
    nativeString(
      "Connected (operator: \$operator)",
      status.removePrefix("Connected (operator: ").dropLast(1),
    )
  } else {
    status
  }
}

internal fun gatewayProblemAfterDisconnect(
  problem: GatewayConnectionProblem?,
  statusText: String,
): GatewayConnectionProblem? =
  // Background retries must not erase the recovery action while the route remains unreachable.
  problem?.takeIf {
    (statusText == "Reconnecting…" && it.canAutoRetry) ||
      (it.isNetworkFailure && (statusText == "Connecting…" || statusText == "Reconnecting…"))
  }

internal fun gatewayConnectionDisplay(
  operatorConnected: Boolean,
  nodeConnected: Boolean,
  operatorStatusText: String,
  nodeStatusText: String,
  operatorProblem: GatewayConnectionProblem?,
  nodeProblem: GatewayConnectionProblem?,
): GatewayConnectionDisplay {
  val operator = operatorStatusText.trim()
  val node = nodeStatusText.trim()
  return when {
    operatorConnected && nodeConnected -> {
      GatewayConnectionDisplay(true, GATEWAY_STATUS_CONNECTED, null)
    }

    operatorConnected -> {
      GatewayConnectionDisplay(true, GATEWAY_STATUS_NODE_OFFLINE, nodeProblem)
    }

    nodeConnected -> {
      GatewayConnectionDisplay(
        isConnected = false,
        statusText =
          if (operator.isNotEmpty() && operator != "Offline") {
            gatewayOperatorConnectionState(operator)
          } else {
            GATEWAY_STATUS_OPERATOR_OFFLINE
          },
        problem = operatorProblem,
      )
    }

    operator.isNotBlank() && operator != "Offline" -> {
      GatewayConnectionDisplay(false, operator, operatorProblem)
    }

    else -> {
      GatewayConnectionDisplay(false, node, nodeProblem)
    }
  }
}

internal enum class NodeRuntimeMode {
  Live,
  ScreenshotFixture,
}

internal class SessionObserverVisibility(
  private val isVisible: () -> Boolean,
  private val captureLease: () -> GatewaySession.RequestLease?,
) {
  private val mutex = Mutex()
  private var appliedLease: GatewaySession.RequestLease? = null
  private var appliedVisibility: Boolean? = null

  suspend fun sync() {
    mutex.withLock {
      val lease = captureLease() ?: return@withLock
      val visible = isVisible()
      // Socket-bound declarations must survive reconnect without duplicate
      // foreground RPCs or leaking a queued update onto the next gateway.
      if (appliedVisibility == visible && appliedLease?.isCurrent() == true) return@withLock
      // A timeout can mean the Gateway applied this change but lost its reply.
      // Invalidate the old confirmation first so the next sync cannot skip recovery.
      appliedLease = null
      appliedVisibility = null
      lease.request(
        GatewayMethod.SessionsObserverVisibility.rawValue,
        """{"visible":$visible}""",
      )
      appliedLease = lease
      appliedVisibility = visible
    }
  }
}

/** Presentation of the connection owner's handoff, not saved intent or network health. */
internal data class GatewayConnectionHandoff(
  val focusedStableId: String? = null,
  val pending: Boolean = false,
)

internal sealed interface GatewayTargetSelection {
  class Selected(
    val isCurrent: () -> Boolean,
    val awaitReady: suspend () -> Boolean,
    val selectSession: (sessionKey: String, agentId: String, callerIsCurrent: () -> Boolean) -> Boolean,
  ) : GatewayTargetSelection

  data object Unavailable : GatewayTargetSelection

  data object Retired : GatewayTargetSelection
}

class NodeRuntime internal constructor(
  context: Context,
  val prefs: SecurePrefs = SecurePrefs(context.applicationContext),
  internal val mode: NodeRuntimeMode = NodeRuntimeMode.Live,
  tlsFingerprintProbe: suspend (String, Int) -> GatewayTlsProbeResult = ::probeGatewayTlsFingerprint,
  initialForeground: Boolean = true,
  private val browserSessions: ReverseProxyBrowserSessions? = null,
  initialReconnectSuppressed: Boolean = false,
  private val externalTranscriptCache: ChatTranscriptCache? = null,
  private val screenshotSessionList: () -> String? = { null },
) {
  private val clientDatabases =
    when (mode) {
      NodeRuntimeMode.Live -> {
        AndroidClientDatabases.start(
          context.applicationContext,
          registeredGatewayIds =
            prefs.gatewayRegistry.entries.value
              .map { it.stableId }
              .toSet(),
        )
      }

      // Fixture recovery must never read, migrate, or retire the operator's durable input.
      NodeRuntimeMode.ScreenshotFixture -> {
        AndroidClientDatabases.inMemory(context)
      }
    }
  private val chatTranscriptCache = externalTranscriptCache ?: clientDatabases.transcriptCache()
  private val chatCommandOutbox = clientDatabases.commandOutbox()

  // Reentry retains this runtime, so requester data and both capability paths must share its original mode.
  private val screenshotBranchesEnabled = mode == NodeRuntimeMode.ScreenshotFixture && AndroidScreenshotFixture.branchesEnabled
  private val screenshotRequester by lazy {
    AndroidScreenshotFixture.createRequester(
      branchesEnabled = screenshotBranchesEnabled,
      sessionListOverride = screenshotSessionList,
      onEvent = { event, payload -> chat.handleGatewayEvent(event, payload) },
    )
  }
  private val gatewayAuthLifecycleLock = Any()
  private var gatewayAuthResetInProgress = false
  private var gatewayConnectOperationsInFlight = 0
  private var gatewayConnectOperationsDrained = CompletableDeferred(Unit)

  private val gatewayConnectionHandoffState = MutableStateFlow(GatewayConnectionHandoff())
  internal val gatewayConnectionHandoff: StateFlow<GatewayConnectionHandoff> = gatewayConnectionHandoffState.asStateFlow()

  @Volatile private var connectingEndpoint: GatewayEndpoint? = null
    set(value) {
      field = value
      publishGatewayConnectionHandoff()
    }

  private class GatewayConnectAttempt(
    val id: Long,
    val endpoint: GatewayEndpoint,
  ) {
    val operatorReady = MutableStateFlow<GatewaySession.RequestLease?>(null)
    var operation: GatewayConnectionOperation? = null
    var chatRestoration: Job? = null
    var browserTrust: CompletableDeferred<Boolean>? = null
  }

  private val acceptedConnectAttempt = MutableStateFlow<GatewayConnectAttempt?>(null)
  private val gatewayDataScopeLock = Any()
  private val gatewaySwitchMutex = Mutex()
  private val inlineWidgetRefreshMutex = Mutex()
  private val gatewayLifecycleIntentLock = Any()
  private val gatewayLifecycleIntentSeq = AtomicLong()

  // Guarded by gatewayLifecycleIntentLock; cleared by the next Gateway intent or backgrounding.
  private var pendingForegroundReconnectId: String? = null

  // Retain one pending request while reconciliation awaits cleanup; equal desired values can
  // still require new work after a synchronous retirement or lifecycle invalidation.
  // Initialize before NetworkMonitor can request work during construction.
  private val backgroundGatewayReconciliations = Channel<Unit>(Channel.CONFLATED)

  private var gatewayDataGeneration = 0L

  private data class GatewayDataScope(
    val stableId: String,
    val generation: Long,
  )

  private inner class GatewaySummaryOwner<T> {
    val initialState = GatewaySummaryState<T>()
    private val mutableState = MutableStateFlow(initialState)
    val state: StateFlow<GatewaySummaryState<T>> = mutableState.asStateFlow()
    private var refreshScope: GatewayDataScope? = null

    fun beginRefresh(): GatewayDataScope? =
      synchronized(gatewayDataScopeLock) {
        captureGatewayDataScope()?.also { refreshScope = it }
      }

    fun reset() {
      synchronized(gatewayDataScopeLock) {
        refreshScope = null
        mutableState.value = initialState
      }
    }

    fun update(transform: (GatewaySummaryState<T>) -> GatewaySummaryState<T>) {
      synchronized(gatewayDataScopeLock) {
        mutableState.value = transform(mutableState.value)
      }
    }

    fun isCurrent(requestScope: GatewayDataScope): Boolean =
      synchronized(gatewayDataScopeLock) {
        // Each capture is a request ticket, even on the same connection. A retry
        // retains that ticket; a new refresh or reset retires all its old tails.
        refreshScope === requestScope && isGatewayDataScopeCurrent(requestScope)
      }

    fun publish(
      requestScope: GatewayDataScope,
      transform: (GatewaySummaryState<T>) -> GatewaySummaryState<T>,
    ): Boolean =
      synchronized(gatewayDataScopeLock) {
        if (!isCurrent(requestScope)) return@synchronized false
        update(transform)
        true
      }
  }

  private data class GatewayMethodsSnapshot(
    val approvalRpcFamily: GatewayApprovalRpcFamily,
    val epoch: Long,
  )

  private class PendingExecApprovalWrite(
    val stableId: String,
    val id: String,
    val decision: String,
    // Captured at registration: canonical readback needs it after a refresh has
    // already replaced the visible rows, or the legacy get parse drops the row.
    val createdAtMs: Long?,
    val kind: GatewayApprovalKind,
    val sessionKey: String?,
  ) {
    @Volatile var requestInFlight: Boolean = true
  }

  private data class CronActionResult(
    val message: NativeText?,
    val kind: GatewayCronNoticeKind,
    val refresh: Boolean,
    val runNotStarted: Boolean = false,
  )

  internal constructor(
    context: Context,
    prefs: SecurePrefs,
    chatTranscriptCache: ChatTranscriptCache,
  ) : this(context, prefs, externalTranscriptCache = chatTranscriptCache)

  companion object {
    internal fun forGatewayAuthReset(
      context: Context,
      prefs: SecurePrefs,
      browserSessions: ReverseProxyBrowserSessions? = null,
    ): NodeRuntime = NodeRuntime(context, prefs, browserSessions = browserSessions, initialReconnectSuppressed = true)
  }

  /**
   * Authentication material supplied by setup/manual connect flows before gateway session routing.
   */
  data class GatewayConnectAuth(
    val token: String?,
    val bootstrapToken: String?,
    val password: String?,
    val bootstrapHandoff: ai.openclaw.app.gateway.GatewayBootstrapHandoff? = null,
  )

  private val appContext = context.applicationContext
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val tlsProbeRunner = GatewayTlsProbeRunner(scope, tlsFingerprintProbe)
  private val deviceAuthStore = DeviceAuthStore(prefs)
  val camera =
    CameraCaptureManager(
      context = appContext,
      isForeground = { _isForeground.value },
      cameraEnabled = { prefs.cameraEnabled.value },
      defaultFacing = { prefs.preferredCameraFacing.value },
    )
  val location = LocationCaptureManager(appContext)
  val sms = SmsManager(appContext)
  private val json = Json { ignoreUnknownKeys = true }
  internal val chatSettings =
    GatewayChatSettings(json, prefs) {
      captureGatewayDataScope()?.let { gatewayScope ->
        GatewayChatSettings.Connection(gatewayScope.stableId, canEdit = operatorScopesAllowAdmin(_operatorScopes.value)) { method, params -> requestGatewayData(gatewayScope, method, params) }
      }
    }

  private val voiceWakeManager =
    VoiceWakeManager(
      context = appContext,
      scope = scope,
      recognizer =
        when (mode) {
          NodeRuntimeMode.Live -> AndroidOnDeviceVoiceWakeRecognizer(appContext, scope)
          NodeRuntimeMode.ScreenshotFixture -> PreviewVoiceWakeRecognizer()
        },
      initialTriggerWords = VoiceWakePreferences.defaultTriggerWords,
      onCommand = ::sendVoiceWakeCommand,
    )
  val voiceWakeAvailable: StateFlow<Boolean> = MutableStateFlow(voiceWakeManager.isAvailable).asStateFlow()
  val voiceWakeEnabled: StateFlow<Boolean> = prefs.voiceWakeEnabled
  val voiceWakeWords: StateFlow<List<String>> = prefs.voiceWakeWords
  val voiceWakeIsListening: StateFlow<Boolean> = voiceWakeManager.isListening
  val voiceWakeStatusText: StateFlow<String> = voiceWakeManager.statusText
  val voiceWakeLastTriggeredCommand: StateFlow<String?> = voiceWakeManager.lastTriggeredCommand
  private val voiceWakeWordsSaveSeq = AtomicLong(0)
  private val voiceWakeWordsLock = Any()
  private var voiceWakeWordsRevision = 0L
  private var voiceWakeWordsGatewayStableId: String? = null
  private val voiceWakeWordsSaveState = MutableStateFlow<VoiceWakeWordsSave?>(null)
  internal val voiceWakeWordsSave: StateFlow<VoiceWakeWordsSave?> = voiceWakeWordsSaveState.asStateFlow()

  private val externalAudioCaptureActive = MutableStateFlow(false)
  private val _voiceCaptureMode = MutableStateFlow(VoiceCaptureMode.Off)
  val voiceCaptureMode: StateFlow<VoiceCaptureMode> = _voiceCaptureMode.asStateFlow()
  private val _activeAudioInputDevicePreference = MutableStateFlow<String?>(null)
  val activeAudioInputDevicePreference: StateFlow<String?> = _activeAudioInputDevicePreference.asStateFlow()

  private val discovery =
    GatewayDiscovery(appContext, scope = scope, startActive = false)
  val gateways: StateFlow<List<GatewayEndpoint>> = discovery.gateways

  private val identityStore = DeviceIdentityStore.withPrefs(appContext, prefs)
  private var connectedEndpoint: GatewayEndpoint? = null
    set(value) {
      field = value
      publishGatewayConnectionHandoff()
    }

  // Identity owns an established connection until disconnect/replacement, independently
  // of the UI request or lifecycle sequence that originally admitted it.
  private class GatewayConnectionContext(
    private val initialAuth: GatewayConnectAuth,
    val attempt: GatewayConnectAttempt?,
    val tls: GatewayTlsParams?,
    // A started session owns retries and auth pauses before readiness is published.
    // Only bootstrap without operator auth may admit this role after the node connects.
    var operatorConnectAdmitted: Boolean = false,
  ) {
    val bootstrapHandoff = initialAuth.bootstrapHandoff

    @Volatile var refreshAfterBootstrap = false
    val auth: GatewayConnectAuth
      get() = if (bootstrapHandoff?.completed == true) initialAuth.copy(bootstrapToken = null) else initialAuth
  }

  private var activeGatewayConnection: GatewayConnectionContext? = null

  private val permissionSnapshot = {
    readAndroidPermissionSnapshot(
      context = appContext,
      smsEnabled = SensitiveFeatureConfig.smsEnabled,
      callLogEnabled = SensitiveFeatureConfig.callLogEnabled,
      photosEnabled = SensitiveFeatureConfig.photosEnabled,
      backgroundLocationEnabled = SensitiveFeatureConfig.backgroundLocationEnabled,
    )
  }

  private val motionHandler = MotionHandler(appContext = appContext)

  private val mobileUiHandler = MobileUiHandler()
  private var lastMobileUiConnected = mobileUiHandler.isConnected.value

  private val invokeDispatcher: InvokeDispatcher =
    InvokeDispatcher(
      cameraHandler =
        CameraHandler(
          appContext = appContext,
          camera = camera,
          setCameraAudioCaptureActive = ::setCameraAudioCaptureActive,
        ),
      debugHandler = DebugHandler(appContext = appContext, identityStore = identityStore),
      locationHandler =
        LocationHandler(
          appContext = appContext,
          location = location,
          isForeground = { _isForeground.value },
          locationMode = { locationMode.value },
          backgroundLocationEnabled = { SensitiveFeatureConfig.backgroundLocationEnabled },
          locationPreciseEnabled = { locationPreciseEnabled.value },
        ),
      deviceHandler =
        DeviceHandler(
          appContext = appContext,
          smsEnabled = SensitiveFeatureConfig.smsEnabled,
          callLogEnabled = SensitiveFeatureConfig.callLogEnabled,
          photosEnabled = SensitiveFeatureConfig.photosEnabled,
          permissionSnapshot = permissionSnapshot,
        ),
      notificationsHandler = NotificationsHandler(appContext = appContext),
      systemHandler = SystemHandler(appContext = appContext),
      photosHandler = PhotosHandler(appContext = appContext),
      contactsHandler = ContactsHandler(appContext = appContext),
      calendarHandler = CalendarHandler(appContext = appContext),
      callLogHandler = CallLogHandler(appContext = appContext),
      motionHandler = motionHandler,
      smsHandler = SmsHandler(sms = sms),
      mobileUiHandler = mobileUiHandler,
      talkHandler =
        object : TalkHandler {
          override suspend fun handlePttStart(paramsJson: String?): InvokeResult = handleTalkPttStart()

          override suspend fun handlePttStop(paramsJson: String?): InvokeResult = handleTalkPttStop { talkMode.endPushToTalk() }

          override suspend fun handlePttCancel(paramsJson: String?): InvokeResult = handleTalkPttStop { talkMode.cancelPushToTalk() }

          override suspend fun handlePttOnce(paramsJson: String?): InvokeResult = handleTalkPttOnce()
        },
      isForeground = { _isForeground.value },
      cameraEnabled = { cameraEnabled.value },
      locationEnabled = { locationMode.value != LocationMode.Off },
      sendSmsAvailable = { SensitiveFeatureConfig.smsEnabled && sms.canSendSms() },
      readSmsAvailable = { SensitiveFeatureConfig.smsEnabled && sms.canReadSms() },
      smsSearchPossible = { SensitiveFeatureConfig.smsEnabled && sms.hasTelephonyFeature() },
      callLogAvailable = { SensitiveFeatureConfig.callLogEnabled },
      photosAvailable = { SensitiveFeatureConfig.photosEnabled },
      installedAppsSharingEnabled = { installedAppsSharingEnabled.value },
      debugBuild = { BuildConfig.DEBUG },
      motionActivityAvailable = { motionHandler.isActivityAvailable() },
      motionPedometerAvailable = { motionHandler.isPedometerAvailable() },
      mobileUiAvailable = {
        SensitiveFeatureConfig.accessibilityControlEnabled && mobileUiHandler.isConnected.value
      },
      voiceWakeAvailable = ::isVoiceWakeCapabilityEnabled,
    )

  private val inlineWidgetsAvailable =
    lazy(LazyThreadSafetyMode.PUBLICATION) { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }

  private val connectionManager: ConnectionManager =
    ConnectionManager(
      prefs = prefs,
      advertisedCapabilities = invokeDispatcher::buildCapabilities,
      advertisedCommands = invokeDispatcher::buildInvokeCommands,
      inlineWidgetsAvailable = inlineWidgetsAvailable::value,
      permissionSnapshot = permissionSnapshot,
      credentials = { stableId -> browserSessions?.pending(stableId)?.replacement ?: prefs.loadGatewayCredentials(stableId) },
      manualTls = { endpoint ->
        prefs.gatewayRegistry.entries.value
          .firstOrNull { it.stableId == endpoint.stableId }
          ?.tls ?: manualTls.value
      },
    )
  private var lastNodeConnectOptions: GatewayConnectOptions? = null
  private var lastVoiceWakeCapabilityEnabled = isVoiceWakeCapabilityEnabled()

  /**
   * Pending TLS trust decision when a gateway certificate is new or has changed.
   */
  data class GatewayTrustPrompt(
    val endpoint: GatewayEndpoint,
    val fingerprintSha256: String?,
    val auth: GatewayConnectAuth,
    val previousFingerprintSha256: String? = null,
    val probeFailure: GatewayTlsProbeFailure? = null,
    val systemTrustAvailable: Boolean = false,
    val systemTrustLost: Boolean = false,
  )

  data class VoiceE2eSliceResult(
    val mode: String,
    val status: String,
    val userText: String?,
    val assistantText: String?,
  )

  data class VoiceE2eResult(
    val normal: VoiceE2eSliceResult?,
    val realtime: VoiceE2eSliceResult?,
  )

  private val _desktopCommands =
    MutableSharedFlow<DesktopCommandPresentation>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
  val desktopCommands: SharedFlow<DesktopCommandPresentation> = _desktopCommands.asSharedFlow()

  private val _gatewayControlPage = MutableStateFlow<GatewayControlPage?>(null)
  val gatewayControlPage: StateFlow<GatewayControlPage?> = _gatewayControlPage.asStateFlow()
  private val _gatewayMethods = MutableStateFlow<Set<String>?>(null)
  val gatewayMethods: StateFlow<Set<String>?> = _gatewayMethods.asStateFlow()
  private val _desktopObserveAvailable = MutableStateFlow(false)
  val desktopObserveAvailable: StateFlow<Boolean> = _desktopObserveAvailable.asStateFlow()
  private val _nodeConnected = MutableStateFlow(false)
  val nodeConnected: StateFlow<Boolean> = _nodeConnected.asStateFlow()
  private val _nodeCapabilityApproval = MutableStateFlow<GatewayNodeCapabilityApproval>(GatewayNodeCapabilityApproval.Loading)
  val nodeCapabilityApproval: StateFlow<GatewayNodeCapabilityApproval> = _nodeCapabilityApproval.asStateFlow()
  private val nodeApproval = GatewayNodeApproval()
  val nodeApprovalAction: StateFlow<GatewayNodeApprovalActionState> = nodeApproval.state

  private val _gatewayConnectionDisplay = MutableStateFlow(GatewayConnectionDisplay(false, GATEWAY_STATUS_OFFLINE, null))
  val gatewayConnectionDisplay: StateFlow<GatewayConnectionDisplay> = _gatewayConnectionDisplay.asStateFlow()
  private val _operatorScopes = MutableStateFlow<List<String>>(emptyList())
  val operatorScopes: StateFlow<List<String>> = _operatorScopes.asStateFlow()
  val operatorAdminScopeAvailable: StateFlow<Boolean> =
    operatorScopes
      .map { scopes -> scopes.any { it == OperatorAdminScope } }
      .stateIn(scope, SharingStarted.Eagerly, false)

  private val _operatorRoleAllowsAdmin = MutableStateFlow<Boolean?>(null)
  val operatorRoleAllowsAdmin: StateFlow<Boolean?> = _operatorRoleAllowsAdmin.asStateFlow()

  private val _pendingGatewayTrust = MutableStateFlow<GatewayTrustPrompt?>(null)
  val pendingGatewayTrust: StateFlow<GatewayTrustPrompt?> = _pendingGatewayTrust.asStateFlow()
  private val connectAttemptSeq = AtomicLong(0)

  /**
   * Builds the node-owned session key from stable device identity plus optional active agent.
   */
  private fun resolveNodeMainSessionKey(agentId: String? = null): String {
    val deviceId = identityStore.loadOrCreate().deviceId
    return buildNodeMainSessionKey(deviceId, agentId)
  }

  private val _mainSessionKey = MutableStateFlow(resolveNodeMainSessionKey())
  val mainSessionKey: StateFlow<String> = _mainSessionKey.asStateFlow()

  private val _serverName = MutableStateFlow<String?>(null)
  val serverName: StateFlow<String?> = _serverName.asStateFlow()

  private val _remoteAddress = MutableStateFlow<String?>(null)
  val remoteAddress: StateFlow<String?> = _remoteAddress.asStateFlow()

  private val _gatewayVersion = MutableStateFlow<String?>(null)
  val gatewayVersion: StateFlow<String?> = _gatewayVersion.asStateFlow()

  private val _gatewayUpdateAvailable = MutableStateFlow<GatewayUpdateAvailableSummary?>(null)
  val gatewayUpdateAvailable: StateFlow<GatewayUpdateAvailableSummary?> = _gatewayUpdateAvailable.asStateFlow()

  private val _gatewayMediaBasePath = MutableStateFlow<String?>(null)
  val gatewayMediaBasePath: StateFlow<String?> = _gatewayMediaBasePath.asStateFlow()
  private val _gatewayAllowsEmbedScripts = MutableStateFlow(false)
  val gatewayAllowsEmbedScripts: StateFlow<Boolean> = _gatewayAllowsEmbedScripts.asStateFlow()

  @Volatile
  private var appearancePreferenceScopeOwner: GatewayAppearanceScopeOwner? = null

  private val appearancePreferenceRefreshGuard = LatestGatewayRefreshGuard()
  private val appearancePreferenceWriteMutexes = appearancePreferenceKeys.associateWith { Mutex() }
  private val _modelCatalog = MutableStateFlow<List<GatewayModelSummary>>(emptyList())
  private val modelCatalogRefreshGuard = LatestGatewayRefreshGuard()
  private var modelCatalogRefresh: ModelCatalogRefresh? = null
  private var modelCatalogNeedsStatusRefresh = false
  private var legacyMetadataRefreshJob: Job? = null
  private var legacyMetadataRefreshPending = false
  val modelCatalog: StateFlow<List<GatewayModelSummary>> = _modelCatalog.asStateFlow()
  private val _providerModelCatalog = MutableStateFlow<List<GatewayModelSummary>>(emptyList())
  val providerModelCatalog: StateFlow<List<GatewayModelSummary>> = _providerModelCatalog.asStateFlow()
  private val _providerModelCatalogRefreshing = MutableStateFlow(false)
  val providerModelCatalogRefreshing: StateFlow<Boolean> = _providerModelCatalogRefreshing.asStateFlow()
  private val _providerModelCatalogErrorText = MutableStateFlow<NativeText?>(null)
  val providerModelCatalogErrorText: StateFlow<String?> = _providerModelCatalogErrorText.resolveOptionalNativeText()
  private val providerModelCatalogRefreshGuard = LatestGatewayRefreshGuard()

  private class ModelCatalogRefresh(
    val generation: Long,
  ) {
    var statusRequested = false
  }

  private var providerModelCatalogRefresh: ModelCatalogRefresh? = null
  private var providerModelCatalogNeedsStatusRefresh = true
  private val _modelAuthProviders = MutableStateFlow<List<GatewayModelProviderSummary>>(emptyList())
  val modelAuthProviders: StateFlow<List<GatewayModelProviderSummary>> = _modelAuthProviders.asStateFlow()
  private val _providerSignInMethods = MutableStateFlow<List<GatewayProviderSignInMethod>>(emptyList())
  val providerSignInMethods: StateFlow<List<GatewayProviderSignInMethod>> = _providerSignInMethods.asStateFlow()
  private val talkSetupRefreshGuard = LatestGatewayRefreshGuard()
  private val _talkSetupReadiness = MutableStateFlow(GatewayTalkSetupReadiness.unverified())
  val talkSetupReadiness: StateFlow<GatewayTalkSetupReadiness> = _talkSetupReadiness.asStateFlow()
  private val _gatewayDefaultAgentId = MutableStateFlow<String?>(null)
  val gatewayDefaultAgentId: StateFlow<String?> = _gatewayDefaultAgentId.asStateFlow()
  private val gatewayDefaultAgentRevision = AtomicLong(0)
  private var gatewayDefaultAgentStableId: String? = null

  private fun updateGatewayDefaultAgentId(agentId: String?) {
    val normalized = agentId?.trim()?.ifEmpty { null }
    val ownerStableId = normalized?.let { chatCacheGatewayId() }
    if (_gatewayDefaultAgentId.value == normalized && gatewayDefaultAgentStableId == ownerStableId) return
    // Revision first: a send may observe either side of the value write, but never a new
    // owner paired with the previous epoch during an A -> B -> A transition.
    gatewayDefaultAgentRevision.incrementAndGet()
    _gatewayDefaultAgentId.value = normalized
    gatewayDefaultAgentStableId = ownerStableId
    chat.onDefaultAgentChanged(normalized)
  }

  private val _gatewayAgents = MutableStateFlow<List<GatewayAgentSummary>>(emptyList())
  val gatewayAgents: StateFlow<List<GatewayAgentSummary>> = _gatewayAgents.asStateFlow()

  // The focused Gateway owns this choice for the runtime's lifetime; replacing a
  // socket must not rebind Chat or Talk to the default agent.
  @Volatile private var selectedChatAgentId: String? = null
  private val chatSelectionSeq = AtomicLong(0)
  private val pendingVoiceWakeChat = MutableStateFlow<String?>(null)
  private var pendingReopenedChat: ChatComposerOwner? = null
  internal val voiceWakeChatPending = pendingVoiceWakeChat.map { it != null }
  private val _cronStatus = MutableStateFlow(GatewayCronStatus(enabled = false, jobs = 0, nextWakeAtMs = null))
  val cronStatus: StateFlow<GatewayCronStatus> = _cronStatus.asStateFlow()
  private val _cronJobs = MutableStateFlow<List<GatewayCronJobSummary>>(emptyList())
  val cronJobs: StateFlow<List<GatewayCronJobSummary>> = _cronJobs.asStateFlow()
  private val _cronJobRevisions = MutableStateFlow<Map<String, Int>>(emptyMap())

  /** Changes the Gateway has announced per automation, for views that show only a few of them. */
  val cronJobRevisions: StateFlow<Map<String, Int>> = _cronJobRevisions.asStateFlow()
  private val _cronRefreshing = MutableStateFlow(false)
  val cronRefreshing: StateFlow<Boolean> = _cronRefreshing.asStateFlow()
  private val _cronErrorText = MutableStateFlow<NativeText?>(null)
  val cronErrorText: StateFlow<String?> = _cronErrorText.resolveOptionalNativeText()
  private val _cronJobDetailState = MutableStateFlow<GatewayCronJobDetailState>(GatewayCronJobDetailState.Idle)
  val cronJobDetailState: StateFlow<GatewayCronJobDetailState> = _cronJobDetailState.asStateFlow()
  private val _cronRunHistoryState = MutableStateFlow<GatewayCronRunHistoryState>(GatewayCronRunHistoryState.Idle)
  val cronRunHistoryState: StateFlow<GatewayCronRunHistoryState> = _cronRunHistoryState.asStateFlow()
  private val _cronActionState = MutableStateFlow<GatewayCronActionState>(GatewayCronActionState.Idle)
  val cronActionState: StateFlow<GatewayCronActionState> = _cronActionState.asStateFlow()
  private val _pendingCronRunJobIds = MutableStateFlow<Set<String>>(emptySet())
  val pendingCronRunJobIds: StateFlow<Set<String>> = _pendingCronRunJobIds.asStateFlow()
  private val cronJobDetailRequestGuard = CronJobDetailRequestGuard()
  private val cronRunHistoryRequestGuard = CronJobDetailRequestGuard()
  private val cronRefreshGuard = LatestGatewayRefreshGuard()
  private val cronActionMutex = Mutex()
  private val pendingCronRunRegistry = PendingCronRunRegistry()
  private val usageSummary = GatewaySummaryOwner<GatewayUsageSummary>()
  val usageState: StateFlow<GatewaySummaryState<GatewayUsageSummary>> = usageSummary.state
  private var usageIncompleteRetryJob: Job? = null
  private val usageReportLoader = UsageReportLoader(scope, ::requestUsageReport)
  val usageReportState: StateFlow<UsageReportState> = usageReportLoader.state
  private val agentUsageReportLoader = UsageReportLoader(scope, ::requestUsageReport)
  val agentUsageReportState: StateFlow<UsageReportState> = agentUsageReportLoader.state
  private val skillsSummary = GatewaySummaryOwner<List<GatewaySkillSummary>>()
  val skillsState: StateFlow<GatewaySummaryState<List<GatewaySkillSummary>>> = skillsSummary.state
  private val _skillsAgentId = MutableStateFlow<String?>(null)

  val skillsAgentId: StateFlow<String?> = _skillsAgentId.asStateFlow()
  private val _gatewayHostPlatform = MutableStateFlow<String?>(null)
  val gatewayHostPlatform: StateFlow<String?> = _gatewayHostPlatform.asStateFlow()
  private val _sessionCatalogAvailable = MutableStateFlow(false)
  val sessionCatalogAvailable: StateFlow<Boolean> = _sessionCatalogAvailable.asStateFlow()

  @Volatile private var pinGrantIfProfileVerified: PersonalSessionPinAccess.Verified? = null
  private val personalSessionPinAccessState = MutableStateFlow<PersonalSessionPinAccess>(PersonalSessionPinAccess.Unsupported)
  internal val personalSessionPinAccess = personalSessionPinAccessState.asStateFlow()
  private val _sessionDiffAvailable = MutableStateFlow(false)
  val sessionDiffAvailable: StateFlow<Boolean> = _sessionDiffAvailable.asStateFlow()
  private val chatPermissionSettingsAvailableState = MutableStateFlow(false)
  internal val chatPermissionSettingsAvailable: StateFlow<Boolean> = chatPermissionSettingsAvailableState.asStateFlow()
  private val _sessionCatalogState = MutableStateFlow(SessionCatalogState())
  val sessionCatalogState: StateFlow<SessionCatalogState> = _sessionCatalogState.asStateFlow()
  private val sessionCatalogRefreshSeq = AtomicLong(0)
  private val sessionCatalogListMutex = Mutex()
  private val sessionCatalogContinueSeq = AtomicLong(0)
  private val sessionCatalogContinueMutex = Mutex()
  private val sessionCatalogProgressOwner = AtomicReference<SessionCatalogProgressOwner?>(null)
  private val plugins = GatewayPlugins(scope = { scope }, lease = ::captureGatewayConnectionLease, json = json)
  val pluginsState: StateFlow<GatewayPluginsState> = plugins.state
  private val _clawHubSkillMethods = MutableStateFlow<Set<String>>(emptySet())
  val clawHubSkillMethods: StateFlow<Set<String>> = _clawHubSkillMethods.asStateFlow()
  private val systemAgentChatSupported = MutableStateFlow<Boolean?>(null)
  private val _skillMutationKeys = MutableStateFlow<Set<String>>(emptySet())
  val skillMutationKeys: StateFlow<Set<String>> = _skillMutationKeys.asStateFlow()
  private val _clawHubSkillSearchState = MutableStateFlow(GatewayClawHubSkillSearchState())
  val clawHubSkillSearchState: StateFlow<GatewayClawHubSkillSearchState> =
    _clawHubSkillSearchState.asStateFlow()
  private val clawHubSkillSearchSeq = AtomicLong(0)
  private val emptyNodesDevicesSummary =
    GatewayNodesDevicesSummary(nodes = emptyList(), pendingDevices = emptyList(), pairedDevices = emptyList())
  private val _nodesDevicesSummary = MutableStateFlow(emptyNodesDevicesSummary)
  val nodesDevicesSummary: StateFlow<GatewayNodesDevicesSummary> = _nodesDevicesSummary.asStateFlow()
  private val _nodesDevicesRefreshing = MutableStateFlow(false)
  val nodesDevicesRefreshing: StateFlow<Boolean> = _nodesDevicesRefreshing.asStateFlow()
  private val _nodesDevicesErrorText = MutableStateFlow<NativeText?>(null)
  val nodesDevicesErrorText: StateFlow<String?> = _nodesDevicesErrorText.resolveOptionalNativeText()
  private val _confirmedDevicePairing = MutableStateFlow<GatewayDevicePairingMutation?>(null)
  val confirmedDevicePairing: StateFlow<GatewayDevicePairingMutation?> = _confirmedDevicePairing.asStateFlow()
  private val _devicePairingCapabilities = MutableStateFlow(GatewayDevicePairingCapabilities())
  val devicePairingCapabilities: StateFlow<GatewayDevicePairingCapabilities> =
    _devicePairingCapabilities.asStateFlow()
  private val _devicePairingMutation = MutableStateFlow<GatewayDevicePairingMutation?>(null)
  val devicePairingMutation: StateFlow<GatewayDevicePairingMutation?> = _devicePairingMutation.asStateFlow()
  private val devicePairingMutationLock = Any()
  private val nodeApprovalRefreshGuard = LatestGatewayRefreshGuard()
  private val mutableExecApprovalInbox = MutableStateFlow(GatewayExecApprovalInboxState())
  internal val execApprovalInbox: StateFlow<GatewayExecApprovalInboxState> = mutableExecApprovalInbox.asStateFlow()
  private val execApprovalsRefreshSeq = AtomicLong(0)
  private val execApprovalsStateLock = Any()
  private var execApprovalExpiryJob: Job? = null
  private var execApprovalsSnapshotReady = false
  private val resolvedExecApprovalIds = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())
  private val pendingExecApprovalWrites = mutableMapOf<String, PendingExecApprovalWrite>()

  // Each hello pins one approval RPC family. The epoch prevents an old socket's
  // response from publishing into a replacement socket on the same stable endpoint.
  private val gatewayMethodsLock = Any()
  private var gatewayApprovalRpcFamily = GatewayApprovalRpcFamily.Unavailable
  private var gatewayAdvertisedMethods: Set<String>? = null
  private var gatewayMethodCatalogPresent = false
  private var gatewayAdvertisedCapabilities: Set<String>? = null
  private val gatewayMethodsEpoch = MutableStateFlow(0L)
  internal val gatewayCatalogRevision: StateFlow<Long> = gatewayMethodsEpoch.asStateFlow()

  private val channelsSummary = GatewaySummaryOwner<GatewayChannelsSummary>()
  val channelsState: StateFlow<GatewaySummaryState<GatewayChannelsSummary>> = channelsSummary.state
  private val healthLogsSummary = GatewaySummaryOwner<GatewayHealthLogsSummary>()
  val healthLogsState: StateFlow<GatewaySummaryState<GatewayHealthLogsSummary>> = healthLogsSummary.state

  private val _isForeground = MutableStateFlow(initialForeground)
  val isForeground: StateFlow<Boolean> = _isForeground.asStateFlow()

  private data class TalkPttOwnership(
    val captureId: String,
    val epoch: Long,
  )

  private data class VoiceWakeSuppressionUpdate(
    val reason: VoiceWakeSuppressionReason,
    val suppressed: Boolean,
    val revision: Long,
  )

  private enum class LocalMicOwner(
    val suppressionReason: VoiceWakeSuppressionReason,
    val busyMessage: String,
  ) {
    VoiceNote(VoiceWakeSuppressionReason.VoiceNote, "MIC_BUSY: voice note recording is active"),
    Dictation(VoiceWakeSuppressionReason.Dictation, "MIC_BUSY: dictation is active"),
    Camera(VoiceWakeSuppressionReason.Camera, "MIC_BUSY: camera audio recording is active"),
  }

  private val voiceLifecycleEpoch = AtomicLong()
  private val voiceCaptureOwnershipEpoch = AtomicLong()
  private val talkPttCommandEpoch = AtomicLong()
  private val talkPttOwnership = AtomicReference<TalkPttOwnership?>()

  // Keep ownership epochs and their service/capture state transitions atomic.
  // Otherwise stale PTT cleanup can pass its epoch check before a UI mode change.
  private val voiceCaptureOwnershipLock = Any()
  private var voiceWakeSuppressionRevision = 0L
  private var localMicOwner: LocalMicOwner? = null
  private val voiceReplySpeechDepth = AtomicInteger(0)
  private val voiceCapturePreparationMutex = Mutex()

  @Volatile private var nodePresenceAliveLastSuccessAtMs: Long? = null
  private var nodeHostStatsJob: Job? = null
  private var operatorConnected = false
  private var operatorStatusText: String = "Offline"
  private var nodeStatusText: String = "Offline"
  private var operatorConnectionProblem: GatewayConnectionProblem? = null
  private var nodeConnectionProblem: GatewayConnectionProblem? = null
  private var gatewayRetirementDisplay: GatewayConnectionDisplay? = null
  private var gatewayStandaloneDisplay: GatewayConnectionDisplay? = null
  private var gatewayConnectionOperation: GatewayConnectionOperation? = null
    set(value) {
      field = value
      publishGatewayConnectionHandoff()
    }

  private fun publishGatewayConnectionHandoff() {
    gatewayConnectionHandoffState.value =
      GatewayConnectionHandoff(
        focusedStableId = connectedEndpoint?.stableId,
        // An accepted target owns TLS/trust after its queue operation finishes.
        // Socket readiness is deliberately excluded: offline composers remain usable.
        pending = gatewayConnectionOperation != null || connectingEndpoint != null || acceptedConnectAttempt.value?.chatRestoration?.isCompleted == false,
      )
  }

  private var tlsProbeJob: Job? = null
  private var operatorAgentBootstrapJob: Job? = null

  internal class GatewayConnectionOperation(
    private val isCurrent: () -> Boolean,
    val callerIsCurrent: () -> Boolean,
  ) : () -> Boolean {
    var deadline: Job? = null
    var handedOff = false
    var waitingForAdmission = true
    var deadlineExpired = false
    var browserTarget: okhttp3.HttpUrl? = null
    var awaitBrowserTrust: suspend () -> Boolean = { false }

    // Set by the timeout recovery action: open manual pin entry instead of re-probing a handshake that stalls.
    var manualTlsTrust = false

    override fun invoke(): Boolean = isCurrent()
  }

  private val gatewayStatusLock = Any()
  internal val chatPeople = ChatSessionPeople(scope, json)
  internal val chatPullRequests = ChatPullRequests(scope, json)

  private val operatorSession: GatewaySession =
    GatewaySession(
      scope = scope,
      isForeground = { _isForeground.value },
      identityStore = identityStore,
      deviceAuthStore = deviceAuthStore,
      onConnected = { hello ->
        recordConnectedGateway()
        _serverName.value = hello.serverName
        _remoteAddress.value = hello.remoteAddress
        _gatewayVersion.value = hello.serverVersion
        _gatewayUpdateAvailable.value = hello.updateAvailable
        chat.onOperatorHello(hello)
        plugins.onConnected(hello.bootId)
        sideChats.current.value
          ?.controller
          ?.onOperatorHello(hello)
        val operatorScopes = normalizeOperatorScopes(hello.authScopes)
        _operatorScopes.value = operatorScopes
        _operatorRoleAllowsAdmin.value = hello.authRoleAllowsAdmin
        chat.setReactionAccess(
          ChatReactionAccess(role = hello.authRole, scopes = operatorScopes.toSet(), sessionCap = hello.authSessionCap),
        )
        synchronized(gatewayDataScopeLock) { appearancePreferenceScopeOwner = null }
        replaceGatewayMethods(hello.methods)
        replaceGatewayCapabilities(hello.capabilities, personalPinGrant(hello, operatorScopes))
        // Pairing capabilities require positive hello advertisement; an unknown catalog grants none.
        _devicePairingCapabilities.value =
          selectGatewayDevicePairingCapabilities(hello.methods.orEmpty(), operatorScopes)
        _gatewayMediaBasePath.value = null
        _gatewayAllowsEmbedScripts.value = false
        refreshGatewayControlPage(
          operatorReady = true,
          browserFocusAvailable = hello.capabilities?.contains("control-ui-browser-focus") == true,
        )
        if (selectedChatAgentId != null) {
          completeOperatorConnection()
          synchronized(gatewayDataScopeLock) {
            val mainSessionKey = prepareMainSessionKey(selectedChatAgentId)
            // Create/adopt before history refresh; this keeps the first connected read on the
            // device-owned session without changing the shipped key or its existing transcript.
            chat.onGatewayConnected(mainSessionBinding(mainSessionKey))
          }
        } else {
          // Hello describes Gateway routing, not the agents this operator may use.
          publishAgentDiscoveryUnavailable("Loading available agents…")
        }
        refreshAgents()
        operatorSession.captureRequestLease()?.let {
          chatPeople.connect(it, operatorSession.sessionRouting, hello.hasMultiplePeople)
          chatPullRequests.connect(it, operatorSession.sessionRouting)
        }
      },
      onDisconnected = { message ->
        chatPeople.disconnect()
        chatPullRequests.disconnect()
        operatorAgentBootstrapJob?.cancel()
        operatorAgentBootstrapJob = null
        if (wearRealtimeTalkControllerLazy.isInitialized()) wearRealtimeTalkController.abort()
        clearOperatorGatewayState(retirePendingCronRuns = false)
        chat.applyMainSessionKey(resolveMainSessionKey())
        chat.onDisconnected(message)
        sideChats.current.value
          ?.controller
          ?.onDisconnected(message)
        val wearFailure = wearConnectionFailure(operatorConnectionProblem?.code, message)
        updateStatus {
          operatorConnected = false
          operatorConnectionProblem = gatewayProblemAfterDisconnect(operatorConnectionProblem, message)
          operatorStatusText = operatorConnectionProblem?.takeIf { it.isNetworkFailure }?.message ?: message
        }
        publishOperatorConnection(connected = false, status = message, failure = { wearFailure })
      },
      onConnectFailure = { error, pauseReconnect ->
        operatorAgentBootstrapJob?.cancel()
        operatorAgentBootstrapJob = null
        if (wearRealtimeTalkControllerLazy.isInitialized()) wearRealtimeTalkController.abort()
        val problem = gatewayConnectionProblem(error, pauseReconnect)
        updateStatus {
          operatorConnected = false
          operatorStatusText = problem.message
          operatorConnectionProblem = problem
        }
        publishOperatorConnection(connected = false, status = problem.message, failure = { wearConnectionFailure(problem.code, problem.message) })
      },
      onEvent = ::handleGatewayEvent,
      customHeadersProvider = prefs::loadGatewayCustomHeaders,
      ingressAuthorizationProvider = ::gatewayIngressAuthorization,
    )

  private fun publishOperatorConnection(
    connected: Boolean,
    status: String,
    failure: () -> WearConnectionFailure? = { null },
  ) {
    systemAgentChatController.refresh(startIfNeeded = false)
    micCapture.onGatewayConnectionChanged(connected)
    wearProxyBridge()?.publishConnection(connected = connected, status = status, failure = failure())
  }

  private fun completeOperatorConnection() {
    talkMode.invalidateConfig()
    if (voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.invalidateConfig()
    }
    updateStatus {
      operatorConnectionProblem = null
      operatorConnected = true
      operatorStatusText = "Connected"
    }
    publishOperatorConnection(connected = true, status = "Connected")
    sideChats.current.value
      ?.controller
      ?.onGatewayConnected()
    // Bootstrap can connect the node before operator access is ready.
    refreshNodesDevices()
    scope.launch {
      val gatewayScope = captureGatewayDataScope() ?: return@launch
      val lease = operatorSession.captureRequestLease(gatewayScope.stableId) ?: return@launch
      refreshCurrentProfileId(gatewayScope, lease)
    }
    scope.launch {
      subscribeOperatorSessionEvents()
      refreshBrandingFromGateway()
      refreshWakeWordsFromGateway()
      refreshExecApprovalsFromGateway()
    }
  }

  private fun publishAgentDiscoveryUnavailable(message: String) {
    updateStatus {
      operatorConnected = false
      operatorConnectionProblem = null
      operatorStatusText = message
    }
    publishOperatorConnection(connected = false, status = message)
  }

  private val sessionObserverVisibility =
    SessionObserverVisibility(
      isVisible = { _isForeground.value },
      captureLease = { operatorSession.captureRequestLease() },
    )

  internal val systemAgentChatController by lazy {
    SystemAgentChatController(
      scope = scope,
      access = {
        SystemAgentGatewayAccess(
          connected = operatorConnected,
          hasAdminScope = _operatorScopes.value.any { it == OperatorAdminScope },
          supportsMethod = systemAgentChatSupported.value,
          gatewayId =
            when (mode) {
              NodeRuntimeMode.Live -> operatorSession.currentEndpointStableId()
              NodeRuntimeMode.ScreenshotFixture -> AndroidScreenshotFixture.gatewayId
            },
        )
      },
      captureLease = { gatewayId ->
        when (mode) {
          NodeRuntimeMode.Live -> {
            operatorSession.captureRequestLease(gatewayId)
          }

          NodeRuntimeMode.ScreenshotFixture -> {
            GatewaySession.RequestLease(endpointStableId = AndroidScreenshotFixture.gatewayId) { method, paramsJson, _, withEnqueue ->
              withEnqueue {}
              screenshotRequester(method, paramsJson)
            }
          }
        }
      },
      json = json,
    )
  }

  private data class SecondaryOperatorRuntime(
    val endpoint: GatewayEndpoint?,
    val session: GatewaySession,
    val proxyReconnectPaused: Boolean = false,
  )

  private val secondaryOperatorSessions = ConcurrentHashMap<String, SecondaryOperatorRuntime>()

  private fun wearProxyController(
    lease: GatewaySession.RequestLease?,
    sourceNodeId: String,
  ): WearProxyController =
    WearProxyController(
      // The roster identifies its physical connection without exposing the endpoint address.
      gatewayRoute = lease?.endpointStableId?.let(::wearSha256Hex),
      requestGateway = { method, params, sendRoute ->
        if (method == "chat.history") followOnWatch(lease, sourceNodeId, params)
        requestWearGateway(lease, method, params, sendRoute)
      },
      isGatewayConnected = operatorSession::isReady,
      gatewayStatusText = { synchronized(gatewayStatusLock) { operatorStatusText } },
      gatewayProblemCode = { synchronized(gatewayStatusLock) { operatorConnectionProblem?.code } },
      hasOperatorAdminScope = { OperatorAdminScope in _operatorScopes.value },
      supportsSessionModelCatalog = { gatewayAdvertisesCapability("session-scoped-model-catalog") == true },
      activeAgentId = ::currentWearAgentId,
      activeSessionKey = { chat.sessionKey.value },
      activeReplySessionKey = {
        chat.selectedTalkTarget().let { target -> target.callKey.takeIf { target.gatewayId == lease?.endpointStableId } }
      },
      isProvisionalReplySession = { key -> chat.isProvisionalTalkTarget(lease?.endpointStableId, key) },
      selectedModelRef = { chat.selectedModelRef.value },
      agents = { gatewayAgents.value.selectableAgents() },
      selectGatewayAgent = { agentId ->
        if (gatewayAgents.value.selectableAgents().none { agent -> agent.id == agentId }) {
          false
        } else {
          selectChatAgent(agentId)
          true
        }
      },
      selectSessionModel = { sessionKey, modelRef ->
        chat.setSessionModelAwait(sessionKey = sessionKey, modelRef = modelRef)
      },
      connectGateway = { refreshGatewayConnection() },
      disconnectGateway = { disconnect() },
      loadAgentPulse = ::loadWearAgentPulse,
      readChatReply = ::readWearChatReply,
      readTalkReply = { nodeId, sessionKey, attemptId, entryId, offset, revision ->
        wearRealtimeTalkController.readReply(nodeId, sessionKey, attemptId, entryId, offset, revision)
      },
      startRealtimeTalk = { nodeId, sessionKey, attemptId, language, attemptScopedAudio ->
        if (startWearRealtimeTalk(nodeId, sessionKey, attemptId, language, attemptScopedAudio)) wearRealtimeTalkSnapshot.value else null
      },
      stopRealtimeTalk = { nodeId, attemptId ->
        if (stopWearRealtimeTalk(nodeId, attemptId)) wearRealtimeTalkSnapshot.value else null
      },
    )

  private suspend fun readWearChatReply(
    sessionKey: String,
    agentId: String,
    entryId: String,
    offset: Int,
    revision: String?,
  ): WearReplyTextPage {
    val scope = captureGatewayDataScope() ?: return WearReplyTextPage(WearReplyTextStatus.Unavailable)
    val methods = captureGatewayMethods()
    val lease = operatorSession.captureRequestLease(scope.stableId) ?: return WearReplyTextPage(WearReplyTextStatus.Unavailable)
    if (!lease.supportsMethod("chat.message.get")) return WearReplyTextPage(WearReplyTextStatus.Unsupported)
    val selectedAgent = currentWearAgentId()
    val caller = currentCoroutineContext()
    caller.ensureActive()

    fun current() = isGatewayDataScopeCurrent(scope) && isGatewayMethodsSnapshotCurrent(methods) && currentWearAgentId() == selectedAgent
    val params =
      buildJsonObject {
        put("sessionKey", JsonPrimitive(sessionKey))
        put("agentId", JsonPrimitive(agentId))
        put("messageId", JsonPrimitive(entryId))
        put("maxChars", JsonPrimitive(WearReplyText.MAX_TEXT_LENGTH))
      }
    val payload =
      lease.request("chat.message.get", params.toString()) { enqueue ->
        if (!current()) throw GatewayRequestNotEnqueued("Wear reply read retired")
        caller.ensureActive()
        enqueue()
      }
    val page =
      projectWearFullReply(
        json.parseToJsonElement(payload),
        entryId,
        listOf(scope.stableId, scope.generation.toString(), methods.epoch.toString(), agentId, sessionKey, entryId).joinToString("\u0000"),
        offset,
        revision,
      )
    caller.ensureActive()
    var accepted = false
    lease.commitIfCurrent { accepted = current() }
    return if (accepted) page else WearReplyTextPage(WearReplyTextStatus.Changed)
  }

  private fun currentWearAgentId(): String? = resolveAgentIdFromMainSessionKey(mainSessionKey.value) ?: gatewayDefaultAgentId.value

  private suspend fun loadWearAgentPulse(requestedSessionKey: String?): JsonObject {
    val gatewayScope = captureGatewayDataScope()
    val agentId = currentWearAgentId()
    val connected = gatewayScope != null && operatorSession.isReady()
    val swarmSnapshot =
      if (connected && agentId != null && requestedSessionKey != null) {
        readWearAgentPulseComponent(WEAR_AGENT_PULSE_PHONE_BUDGET_MILLIS) {
          chat.readSwarmSnapshotFor(requestedSessionKey, agentId)
        }
      } else {
        null
      }
    // Capture every projection input before the final route check so a route
    // change cannot mix a current swarm result with later-route aggregates.
    val approvals = currentWearAgentPulseApprovals()
    val routeStillCurrent =
      gatewayScope?.let { capturedScope ->
        connected &&
          isGatewayDataScopeCurrent(capturedScope) &&
          operatorSession.isReady() &&
          currentWearAgentId() == agentId
      } == true
    val swarmAvailable =
      routeStillCurrent &&
        requestedSessionKey != null &&
        swarmSnapshot?.isAvailableFor(requestedSessionKey) == true
    return projectWearAgentPulse(
      gatewayConnected = routeStillCurrent,
      swarmAvailable = swarmAvailable,
      swarmGroups = if (swarmAvailable) swarmSnapshot.groups else emptyList(),
      pendingApprovalCount = approvals.pendingCount,
      approvalsAvailable = routeStillCurrent && approvals.available,
      approvalsRefreshing = approvals.refreshing,
    )
  }

  private fun currentWearAgentPulseApprovals(): WearAgentPulseApprovalSnapshot =
    synchronized(execApprovalsStateLock) {
      val inbox = mutableExecApprovalInbox.value
      WearAgentPulseApprovalSnapshot(
        pendingCount = inbox.approvals.size,
        available = execApprovalsSnapshotReady && inbox.errorText == null,
        refreshing = inbox.refreshing,
      )
    }

  private data class WearAgentPulseApprovalSnapshot(
    val pendingCount: Int,
    val available: Boolean,
    val refreshing: Boolean,
  )

  private val micLiveText = liveTextSubscription("android-voice")
  private val wearLiveText = ConcurrentHashMap<String, ChatSessionMessageSubscription>()

  private fun liveTextSubscription(subscriptionId: String) =
    ChatSessionMessageSubscription(
      scope = scope,
      subscriptionId = subscriptionId,
      request = { gatewayId, method, params ->
        operatorSession.requestForEndpoint(gatewayId ?: error("not connected"), method, params)
      },
      methodAdvertised = ::gatewayAdvertisesMethod,
    )

  internal suspend fun handleWearProxyRequest(
    sourceNodeId: String,
    request: WearMessage.Request,
  ): WearMessage.Response = wearProxyController(operatorSession.captureRequestLease(), sourceNodeId).handle(request, sourceNodeId)

  private fun followOnWatch(
    lease: GatewaySession.RequestLease?,
    sourceNodeId: String,
    params: JsonObject,
  ) {
    val sessionKey = (params["sessionKey"] as? JsonPrimitive)?.contentOrNull
    if (lease == null || sessionKey == null) return
    val liveText = wearLiveText.getOrPut(sourceNodeId) { liveTextSubscription("android-wear-$sourceNodeId") }
    scope.launch(start = CoroutineStart.UNDISPATCHED) { liveText.ensure(lease.endpointStableId, sessionKey, agentId = null) }
  }

  private suspend fun requestWearGateway(
    focused: GatewaySession.RequestLease?,
    method: String,
    params: JsonObject,
    sendRoute: String?,
  ): JsonElement {
    val lease =
      if (sendRoute == null || focused?.endpointStableId?.let(::wearSha256Hex) == sendRoute) {
        focused
      } else {
        // The existing fleet owns secondary sockets, their grants, and when they reconnect.
        secondaryOperatorSessions.entries
          .firstOrNull { (id, runtime) -> runtime.endpoint != null && wearSha256Hex(id) == sendRoute }
          ?.let { (id, runtime) -> runtime.session.captureRequestLease(id) }
      }
    val response =
      try {
        if (lease == null) throw GatewayRequestNotEnqueued("No connected Gateway")
        lease.request(method, params.toString())
      } catch (err: GatewayRequestRejected) {
        val error = err.gatewayError
        val reason = error.details?.reason
        val code =
          when {
            method != "chat.send" -> error.code
            error.code == "INVALID_REQUEST" && reason == "chat-input-cancelled" -> reason
            error.code == "UNAVAILABLE" && reason == "chat-input-failed" -> reason
            else -> error.code
          }
        throw WearProxyGatewayException(code, error.message)
      } catch (_: GatewayRequestNotEnqueued) {
        // Only a definite pre-enqueue failure releases the watch's text for editing.
        if (sendRoute != null) throw WearProxyGatewayException("gateway_changed", "Chat's Gateway is offline")
        throw WearProxyGatewayException("unavailable", "Phone gateway is offline")
      } catch (_: GatewayRequestOutcomeUnknown) {
        throw WearProxyGatewayException("unavailable", "Phone gateway request outcome is unknown")
      }
    return try {
      json.parseToJsonElement(response)
    } catch (_: Throwable) {
      throw WearProxyGatewayException("invalid_response", "$method returned invalid JSON")
    }
  }

  private fun wearProxyBridge(): WearProxyBridge? = (appContext as? NodeApp)?.wearProxyBridge

  private fun clearOperatorGatewayState(retirePendingCronRuns: Boolean) {
    invalidateNodeCapabilityApprovalState()
    micLiveText.reset()
    wearLiveText.values.forEach { it.reset() }
    _serverName.value = null
    _remoteAddress.value = null
    _gatewayVersion.value = null
    _gatewayUpdateAvailable.value = null
    replaceGatewayMethods(null, present = false)
    replaceGatewayCapabilities(null)
    _gatewayControlPage.value = _gatewayControlPage.value?.copy(browserFocusAvailable = false)
    _operatorScopes.value = emptyList()
    _operatorRoleAllowsAdmin.value = null
    chat.setReactionAccess(ChatReactionAccess())
    _devicePairingCapabilities.value = GatewayDevicePairingCapabilities()
    _gatewayMediaBasePath.value = null
    _gatewayAllowsEmbedScripts.value = false
    // Offline edits retain their profile or device-local policy; the expired
    // physical lease still prevents requests and response publication.
    appearancePreferenceRefreshGuard.invalidate()
    chatSettings.reset()
    _gatewayAgents.value = emptyList()
    resetLegacyMetadataRefresh()
    modelCatalogRefreshGuard.invalidate()
    modelCatalogRefresh = null
    modelCatalogNeedsStatusRefresh = false
    _modelCatalog.value = emptyList()
    providerModelCatalogRefreshGuard.invalidate()
    providerModelCatalogRefresh = null
    providerModelCatalogNeedsStatusRefresh = true
    _providerModelCatalog.value = emptyList()
    _providerModelCatalogRefreshing.value = false
    _providerModelCatalogErrorText.value = null
    _modelAuthProviders.value = emptyList()
    _providerSignInMethods.value = emptyList()
    talkSetupRefreshGuard.invalidate()
    _talkSetupReadiness.value = GatewayTalkSetupReadiness.unverified()
    voiceWakeWordsSaveSeq.incrementAndGet()
    voiceWakeWordsSaveState.value = null
    cronRefreshGuard.invalidate()
    _cronStatus.value = GatewayCronStatus(enabled = false, jobs = 0, nextWakeAtMs = null)
    _cronJobs.value = emptyList()
    _cronRefreshing.value = false
    _cronErrorText.value = null
    cronJobDetailRequestGuard.cancel { _cronJobDetailState.value = GatewayCronJobDetailState.Idle }
    cronRunHistoryRequestGuard.cancel { _cronRunHistoryState.value = GatewayCronRunHistoryState.Idle }
    _cronActionState.value = GatewayCronActionState.Idle
    if (retirePendingCronRuns) {
      pendingCronRunRegistry.clear { _pendingCronRunJobIds.value = it }
    }
    synchronized(gatewayDataScopeLock) {
      usageIncompleteRetryJob?.cancel()
      usageIncompleteRetryJob = null
      usageSummary.reset()
      usageReportLoader.reset()
      agentUsageReportLoader.reset()
    }
    skillsSummary.reset()
    _skillsAgentId.value = null
    _gatewayHostPlatform.value = null
    plugins.reset(leavingGateway = retirePendingCronRuns)
    synchronized(gatewayDataScopeLock) {
      chatSelectionSeq.incrementAndGet()
      sessionCatalogRefreshSeq.incrementAndGet()
      sessionCatalogContinueSeq.incrementAndGet()
      sessionCatalogProgressOwner.set(null)
      _sessionCatalogState.value = SessionCatalogState()
    }
    _skillMutationKeys.value = emptySet()
    clawHubSkillSearchSeq.incrementAndGet()
    synchronized(gatewayDataScopeLock) {
      // A dropped socket leaves an install's outcome open; only leaving the Gateway retires it.
      _clawHubSkillSearchState.update {
        if (retirePendingCronRuns) GatewayClawHubSkillSearchState() else GatewayClawHubSkillSearchState(releases = it.releases, openReference = it.openReference)
      }
    }
    _nodesDevicesSummary.value = emptyNodesDevicesSummary
    _nodesDevicesRefreshing.value = false
    _nodesDevicesErrorText.value = null
    _confirmedDevicePairing.value = null
    synchronized(devicePairingMutationLock) {
      _devicePairingMutation.value = null
    }
    invalidateExecApprovalRefreshes()
    resolvedExecApprovalIds.clear()
    synchronized(execApprovalsStateLock) {
      execApprovalsSnapshotReady = false
      execApprovalExpiryJob?.cancel()
      execApprovalExpiryJob = null
      if (retirePendingCronRuns) {
        pendingExecApprovalWrites.clear()
      }
    }
    mutableExecApprovalInbox.value = GatewayExecApprovalInboxState()
    channelsSummary.reset()
    healthLogsSummary.reset()
  }

  private suspend fun subscribeOperatorSessionEvents() {
    try {
      operatorSession.request(GatewayMethod.SessionsSubscribe.rawValue, null)
    } catch (err: Throwable) {
      Log.d("OpenClawRuntime", "sessions.subscribe failed: ${err.message ?: err::class.java.simpleName}")
    }
    syncSessionObserverVisibility()
  }

  private suspend fun syncSessionObserverVisibility() {
    try {
      sessionObserverVisibility.sync()
    } catch (err: Throwable) {
      Log.d(
        "OpenClawRuntime",
        "sessions.observer.visibility failed: ${err.message ?: err::class.java.simpleName}",
      )
    }
  }

  private val nodeSession =
    GatewaySession(
      scope = scope,
      isForeground = { _isForeground.value },
      identityStore = identityStore,
      deviceAuthStore = deviceAuthStore,
      onConnected = {
        val connection = activeGatewayConnection
        recordConnectedGateway()
        updateStatus {
          nodeConnectionProblem = null
          _nodeConnected.value = true
          nodeStatusText = "Connected"
        }
        notificationOutbox.onConnected()
        publishNodePresenceAliveBeacon(NodePresenceAliveBeacon.Trigger.Connect)
        startNodeHostStatsReporting()
        refreshNodesDevices()
        val endpoint = connectedEndpoint
        if (connection?.refreshAfterBootstrap == true) {
          // Leave this session's callback lock before replacing both role sockets.
          scope.launch { refreshAcceptedGatewayConnection(connection) }
        } else if (!operatorConnected && endpoint != null && connection != null) {
          maybeStartOperatorSessionAfterNodeConnect(endpoint, connection)
        }
      },
      onDisconnected = { message ->
        invalidateNodeCapabilityApprovalState()
        nodeHostStatsJob?.cancel()
        nodeHostStatsJob = null
        updateStatus {
          _nodeConnected.value = false
          nodeConnectionProblem = gatewayProblemAfterDisconnect(nodeConnectionProblem, message)
          nodeStatusText = nodeConnectionProblem?.takeIf { it.isNetworkFailure }?.message ?: message
        }
      },
      onConnectFailure = { error, pauseReconnect ->
        updateStatus {
          nodeConnectionProblem = gatewayConnectionProblem(error, pauseReconnect)
          nodeStatusText = nodeConnectionProblem?.message ?: error.message
        }
        if (nodeConnectFailureNeedsApprovalRefresh(error)) refreshNodesDevices()
      },
      onEvent = ::handleNodeGatewayEvent,
      onInvoke = { req ->
        invokeDispatcher.handleInvoke(req.command, req.paramsJson)
      },
      customHeadersProvider = prefs::loadGatewayCustomHeaders,
      ingressAuthorizationProvider = ::gatewayIngressAuthorization,
    )

  private val networkMonitor =
    NetworkMonitor(appContext) { available ->
      launchGatewayLifecycle {
        operatorSession.onNetworkAvailabilityChanged(available)
        nodeSession.onNetworkAvailabilityChanged(available)
        secondaryOperatorSessions.values.toList().forEach { it.session.onNetworkAvailabilityChanged(available) }
      }
    }

  private val notificationOutbox: NotificationNodeEventOutbox by lazy {
    NotificationNodeEventOutbox(
      isAuthorized = ::isNotificationEventStillAuthorized,
      isConnected = nodeSession::isReady,
      deliveryIntervalMs = ::notificationDeliveryIntervalMs,
      invalidateConnection = nodeSession::reconnect,
      send = { pending ->
        nodeSession.sendNodeEventWithOutcomeForEndpoint(
          expectedEndpointStableId = pending.gatewayId,
          event = pending.event,
          payloadJson = pending.payloadJson,
        )
      },
    )
  }

  private fun notificationDeliveryIntervalMs(): Long {
    val maxEvents =
      prefs.notificationForwardingMaxEventsPerMinute.value
        .coerceAtLeast(1)
        .toLong()
    return (60_000L + maxEvents - 1L) / maxEvents
  }

  private fun isNotificationEventStillAuthorized(event: PendingNotificationNodeEvent): Boolean {
    if (event.event != "notifications.changed") return false
    if (!DeviceNotificationListenerService.isAccessEnabled(appContext)) return false
    val payload =
      runCatching { event.payloadJson?.let(json::parseToJsonElement).asObjectOrNull() }
        .getOrNull()
        ?: return false
    val packageName = payload["packageName"].asStringOrNull()?.trim().orEmpty()
    if (packageName.isEmpty()) return false
    val policy = prefs.getNotificationForwardingPolicy(appPackageName = appContext.packageName)
    if (event.gatewayId != null && event.gatewayId != prefs.gatewayRegistry.activeStableId.value) return false
    val eventSessionKey = payload["sessionKey"].asStringOrNull()?.trim()?.ifEmpty { null }
    return policy.enabled &&
      policy.sessionKey == eventSessionKey &&
      policy.allowsPackage(packageName) &&
      !policy.isWithinQuietHours(nowEpochMs = System.currentTimeMillis())
  }

  init {
    if (mode == NodeRuntimeMode.Live) {
      scope.launch { notificationOutbox.deliver() }
      DeviceNotificationListenerService.setNodeEventSink { event, payloadJson ->
        notificationOutbox.enqueue(
          PendingNotificationNodeEvent(
            event = event,
            payloadJson = payloadJson,
            gatewayId = prefs.gatewayRegistry.activeStableId.value,
          ),
        )
      }
    }
  }

  private val chatSessionDeletionListenerSequence = AtomicLong()
  private val chatSessionDeletionListeners = ConcurrentHashMap<Long, (ChatSessionDeletion) -> Unit>()

  internal fun addChatSessionDeletionListener(listener: (ChatSessionDeletion) -> Unit): () -> Unit {
    val id = chatSessionDeletionListenerSequence.incrementAndGet()
    chatSessionDeletionListeners[id] = listener
    return { chatSessionDeletionListeners.remove(id) }
  }

  private fun publishChatSessionDeletion(deletion: ChatSessionDeletion) {
    synchronized(gatewayDataScopeLock) { chatSelectionSeq.incrementAndGet() }
    chatSessionDeletionListeners.values.forEach { listener -> listener(deletion) }
  }

  private fun conversationSession(owner: ChatComposerOwner): ChatSessionEntry? {
    if (owner.gatewayStableId != chatCacheGatewayId()) return null
    return chat.sessions.value.firstOrNull { it.key == owner.sessionKey && it.ownerAgentId == owner.agentId }
  }

  private fun liveChatController(
    chatScope: CoroutineScope,
    transcriptCache: ChatTranscriptCache?,
    commandOutbox: ChatCommandOutbox,
  ): ChatController =
    ChatController(
      scope = chatScope,
      session = operatorSession,
      isGatewayReady = { operatorConnected },
      json = json,
      transcriptCache = transcriptCache,
      cacheScope = ::chatCacheScope,
      currentDefaultAgentId = { gatewayDefaultAgentId.value },
      currentDefaultAgentRevision = gatewayDefaultAgentRevision::get,
      gatewayAdvertisesMethod = ::gatewayAdvertisesMethod,
      gatewayAdvertisesCapability = ::gatewayAdvertisesCapability,
      currentGatewayCatalogRevision = { gatewayMethodsEpoch.value },
      inboundMediaBasePath = { _gatewayMediaBasePath.value },
      commandOutbox = commandOutbox,
      recordModelRecent = prefs::recordModelRecent,
      onSessionDeleted = ::publishChatSessionDeletion,
      onOfflineDefaultAgentRestored = { prepareMainSessionKey(it, MainSessionUpdate.Sync) },
      onAssistantReplyFinalized = { owner, runId, text ->
        if (!_isForeground.value) {
          ConversationReplyNotifier(appContext).show(owner, runId, text, conversationSession(owner))
        }
      },
    )

  internal val chat: ChatController =
    when (mode) {
      NodeRuntimeMode.Live -> {
        liveChatController(scope, chatTranscriptCache, chatCommandOutbox)
      }

      NodeRuntimeMode.ScreenshotFixture -> {
        ChatController(
          scope = scope,
          json = json,
          requestGateway = screenshotRequester,
          commandOutbox = chatCommandOutbox,
          cacheScope = { ChatCacheScope(AndroidScreenshotFixture.gatewayId, connectionGeneration = 0L) },
          gatewayAdvertisesMethod = { method ->
            when (method) {
              "sessions.branches.list", "sessions.branches.switch" -> screenshotBranchesEnabled
              else -> true
            }
          },
          gatewayAdvertisesCapability = { it != "chat-input-custody-v1" },
        )
      }
    }.also {
      it.applyMainSessionKey(_mainSessionKey.value)
    }

  init {
    chat.onSessionApprovalReplay = { replay -> (replay["participantApprovals"] as? JsonArray)?.let(chatPeople::replayApprovals) }
    scope.launch { chat.reactionViewerId.collect(chatPeople::setViewer) }
  }

  internal val sideChats =
    SideChats(
      scope = scope,
      chat = { chat },
      allowed = {
        operatorConnected && operatorScopesAllowWrite(_operatorScopes.value) && gatewayAdvertisesCapability("session-side-chat-v1") == true
      },
      createController = { childScope ->
        // Shared recovery would park the open chat's own sends, so a side chat keeps its outbox in memory.
        val storage = AndroidClientDatabases.inMemory(appContext)
        checkNotNull(childScope.coroutineContext[Job]).invokeOnCompletion { storage.close() }
        liveChatController(childScope, transcriptCache = null, commandOutbox = storage.commandOutbox())
      },
    )

  private val messageSpeechControllerLazy =
    lazy {
      MessageSpeechController(
        scope = scope,
        synthesizer = MessageSpeechClient(requestDetailed = operatorSession::requestDetailed, json = json),
        player = TalkAudioPlayer(appContext),
        localSpeech = SystemSpeechSpeaker(appContext),
      ).also { controller ->
        scope.launch {
          controller.state.collect { state ->
            voiceWakeManager.setSuppressed(VoiceWakeSuppressionReason.MessageSpeech, state?.isActive == true)
          }
        }
      }
    }
  private val messageSpeechController: MessageSpeechController
    get() = messageSpeechControllerLazy.value
  internal val messageSpeechState: StateFlow<MessageSpeechState?>
    get() = messageSpeechController.state

  /**
   * Stable per-gateway scope for the offline chat cache; resolved per call so cached transcripts
   * never leak across gateways. Null (nothing paired/configured) disables cache reads and writes.
   */
  private fun chatCacheGatewayId(): String? = connectedEndpoint?.stableId ?: prefs.gatewayRegistry.activeStableId.value

  private fun chatCacheScope(): ChatCacheScope? =
    chatCacheGatewayId()?.let { gatewayId ->
      if (browserSessions?.isPending(gatewayId) == true || hasBrowserAccount(gatewayId, signedOutOnly = true)) return null
      ChatCacheScope(gatewayId = gatewayId, connectionGeneration = connectAttemptSeq.get())
    }

  private val voiceReplySpeakerLazy: Lazy<TalkModeManager> =
    lazy {
      // Reuse the existing TalkMode speech engine for native Android TTS playback
      // without enabling the legacy talk capture loop.
      TalkModeManager(
        context = appContext,
        scope = scope,
        session = operatorSession,
        isConnected = { gatewayConnectionDisplay.value.isConnected },
        gatewayStableId = { connectedEndpoint?.stableId },
        onBeforeSpeak = {
          acquireVoiceReplySpeechSuppression()
          micCapture.pauseForTts()
        },
        onAfterSpeak = {
          try {
            micCapture.resumeAfterTts()
          } finally {
            releaseVoiceReplySpeechSuppression()
          }
        },
      ).also { speaker ->
        speaker.setPlaybackEnabled(prefs.speakerEnabled.value)
      }
    }
  private val voiceReplySpeaker: TalkModeManager
    get() = voiceReplySpeakerLazy.value

  private val micCapture: MicCaptureManager by lazy {
    MicCaptureManager(
      context = appContext,
      scope = scope,
      preferredAudioInputDevice = { prefs.preferredAudioInputDevice.value },
      onAppliedAudioInputChanged = { key ->
        if (_voiceCaptureMode.value == VoiceCaptureMode.ManualMic) {
          _activeAudioInputDevicePreference.value = key
        }
      },
      createTranscriptionSession = {
        val gatewayId = connectedEndpoint?.stableId ?: error("not connected")
        val params =
          buildJsonObject {
            put("mode", JsonPrimitive("transcription"))
            put("transport", JsonPrimitive("gateway-relay"))
            put("brain", JsonPrimitive("none"))
          }
        val response =
          operatorSession.requestForEndpoint(
            gatewayId,
            "talk.session.create",
            params.toString(),
            timeoutMs = 15_000,
          )
        GatewayTranscriptionSession(
          id = parseTalkSessionId(response),
          gatewayId = gatewayId,
        )
      },
      appendTranscriptionAudio = { session, audio, onError ->
        val params =
          buildJsonObject {
            put("sessionId", JsonPrimitive(session.id))
            put("audioBase64", JsonPrimitive(Base64.encodeToString(audio, Base64.NO_WRAP)))
            put("timestamp", JsonPrimitive(SystemClock.elapsedRealtime()))
          }
        operatorSession.sendRequestFrameForEndpoint(
          session.gatewayId,
          "talk.session.appendAudio",
          params.toString(),
          timeoutMs = 8_000,
        ) { error -> onError(error.message) }
      },
      closeTranscriptionSession = { session ->
        val params = buildJsonObject { put("sessionId", JsonPrimitive(session.id)) }
        operatorSession.requestForEndpoint(
          session.gatewayId,
          "talk.session.close",
          params.toString(),
          timeoutMs = 5_000,
        )
      },
      sendToGateway = { message, onRunIdKnown ->
        val gatewayId = connectedEndpoint?.stableId ?: error("not connected")
        val idempotencyKey = UUID.randomUUID().toString()
        // Notify MicCaptureManager of the idempotency key *before* the network
        // call so pendingRunId is set before any chat events can arrive.
        onRunIdKnown(idempotencyKey)
        val sessionKey = resolveMainSessionKey()
        val following = scope.launch { micLiveText.ensure(gatewayId, sessionKey, agentId = null) }
        withTimeoutOrNull(MIC_LIVE_TEXT_WAIT_MS) { following.join() }
        val params =
          buildJsonObject {
            put("sessionKey", JsonPrimitive(sessionKey))
            put("message", JsonPrimitive(message))
            put("thinking", JsonPrimitive(chat.thinkingLevel.value))
            put("timeoutMs", JsonPrimitive(30_000))
            put("idempotencyKey", JsonPrimitive(idempotencyKey))
          }
        val response = operatorSession.requestForEndpoint(gatewayId, "chat.send", params.toString())
        val ack = parseChatSendAck(json, response)
        ack.copy(runId = ack.runId ?: idempotencyKey)
      },
      refreshAfterTerminalSuccess = {
        chat.refresh(retryModelDiscovery = false)
      },
      speakAssistantReply = { text ->
        // Voice-tab replies should speak through the dedicated reply speaker.
        // Relying on talkMode.ttsOnAllResponses here can drop playback if the
        // chat-event path misses the terminal event for this turn.
        voiceReplySpeaker.speakAssistantReply(text)
      },
    ).also { mic ->
      scope.launch {
        mic.isSending.collect { sending -> if (!sending) micLiveText.release() }
      }
    }
  }

  val micIsListening: StateFlow<Boolean>
    get() = micCapture.isListening

  val micEnabled: StateFlow<Boolean>
    get() = micCapture.micEnabled

  val micCooldown: StateFlow<Boolean>
    get() = micCapture.micCooldown

  private val talkMode: TalkModeManager by lazy {
    TalkModeManager(
      context = appContext,
      scope = scope,
      session = operatorSession,
      isConnected = { gatewayConnectionDisplay.value.isConnected },
      gatewayStableId = { connectedEndpoint?.stableId },
      preferredAudioInputDevice = { prefs.preferredAudioInputDevice.value },
      onAppliedAudioInputChanged = { key ->
        if (_voiceCaptureMode.value == VoiceCaptureMode.TalkMode) {
          _activeAudioInputDevicePreference.value = key
        }
      },
      onBeforeSpeak = { micCapture.pauseForTts() },
      onAfterSpeak = { micCapture.resumeAfterTts() },
      isChimeEnabled = { prefs.talkChimeEnabled(it).value },
      captureRelayStopNotification = {
        val ownershipEpoch = voiceCaptureOwnershipEpoch.get()

        fun(isCurrent: () -> Boolean) {
          finishTalkModeAfterRelayClose(ownershipEpoch, isCurrent)
        }
      },
    )
  }

  val talkModeEnabled: StateFlow<Boolean>
    get() = talkMode.isEnabled

  val talkMicrophoneMuted: StateFlow<Boolean>
    get() = talkMode.isMicrophoneMuted

  val talkModeListening: StateFlow<Boolean>
    get() = talkMode.isListening

  val talkModeSpeaking: StateFlow<Boolean>
    get() = talkMode.isSpeaking

  val talkAwaitingAgent: StateFlow<Boolean>
    get() = talkMode.awaitingAgent

  val talkModeStatusText: StateFlow<String>
    get() = talkMode.statusText

  internal val talkPresentation: Flow<TalkPresentation>
    get() = talkMode.presentation

  internal val talkFailureNotice: StateFlow<TalkFailureNotice?>
    get() = talkMode.failureNotice

  private val wearRealtimeLifecycleMutex = Mutex()

  private val wearRealtimeTalkControllerLazy: Lazy<WearRealtimeTalkController> =
    lazy {
      WearRealtimeTalkController(
        scope = scope,
        isConnected = { gatewayConnectionDisplay.value.isConnected },
        requestGateway = { method, paramsJson, timeoutMs ->
          val gatewayId = connectedEndpoint?.stableId ?: error("Gateway not connected")
          operatorSession.requestForEndpoint(gatewayId, method, paramsJson, timeoutMs)
        },
        sendGatewayFrame = { method, paramsJson, timeoutMs, onError ->
          val gatewayId = connectedEndpoint?.stableId ?: error("Gateway not connected")
          operatorSession.sendRequestFrameForEndpoint(gatewayId, method, paramsJson, timeoutMs) { error ->
            onError(error.message)
          }
        },
        sendWatchFrame = { owner, type, payload ->
          val app = appContext as? NodeApp ?: error("Wear channel owner is unavailable")
          app.wearRealtimeChannels.send(owner, type, payload)
        },
        onSnapshot = { snapshot ->
          wearProxyBridge()?.publishTalk(WearRealtimeTalkCodec.encode(snapshot))
        },
        onForceCloseWatchChannel = { owner ->
          scope.launch {
            (appContext as? NodeApp)?.wearRealtimeChannels?.close(owner)
          }
        },
      )
    }

  private val wearRealtimeTalkController: WearRealtimeTalkController
    get() = wearRealtimeTalkControllerLazy.value

  internal val wearRealtimeTalkSnapshot: StateFlow<WearRealtimeTalkSnapshot>
    get() = wearRealtimeTalkController.snapshot

  internal suspend fun startWearRealtimeTalk(
    nodeId: String,
    sessionKey: String,
    attemptId: String,
    language: String?,
    attemptScopedAudio: Boolean,
  ): Boolean {
    if (talkModeEnabled.value || micEnabled.value || micCooldown.value) return false
    val app = appContext as? NodeApp ?: return false
    val claim =
      app.wearRealtimeChannels.claim(
        nodeId = nodeId,
        attemptId = attemptId,
        attemptScopedAudio = attemptScopedAudio,
      ) ?: return false
    val owner = claim.owner
    val resolvedLanguage = talkMode.resolveRealtimeLanguageHint(language)
    var started = false
    return try {
      started =
        wearRealtimeLifecycleMutex.withLock {
          if (talkModeEnabled.value || micEnabled.value || micCooldown.value) {
            return@withLock false
          }
          startWearRealtimeTalkWhileCurrent(
            owner = owner,
            isCurrent = app.wearRealtimeChannels::isCurrent,
            start = { onSessionActivated ->
              wearRealtimeTalkController.start(
                owner = owner,
                sessionKey = sessionKey,
                language = resolvedLanguage,
                onSessionActivated = onSessionActivated,
              )
            },
            stop = { staleOwner ->
              wearRealtimeTalkController.stop(staleOwner)
            },
          )
        }
      started
    } finally {
      if (!started && claim.newlyAcquired) app.wearRealtimeChannels.release(owner)
    }
  }

  internal suspend fun stopWearRealtimeTalk(
    nodeId: String? = null,
    attemptId: String? = null,
  ): Boolean =
    wearRealtimeLifecycleMutex.withLock {
      // The watch closes its channel after receiving the stop response. Closing
      // here races the response and makes a normal stop look like link failure.
      wearRealtimeTalkController.stop(nodeId, attemptId)
    }

  internal suspend fun stopWearRealtimeTalk(owner: WearRealtimeAttemptOwner): Boolean =
    wearRealtimeLifecycleMutex.withLock {
      wearRealtimeTalkController.stop(owner)
    }

  internal fun appendWearRealtimeAudio(
    owner: WearRealtimeAttemptOwner,
    payload: ByteArray,
  ) {
    if (wearRealtimeTalkControllerLazy.isInitialized()) {
      wearRealtimeTalkController.appendAudio(owner, payload)
    }
  }

  private enum class MainSessionUpdate { Sync, Prepare, Select }

  private fun prepareMainSessionKey(
    agentId: String?,
    update: MainSessionUpdate = MainSessionUpdate.Prepare,
  ): String {
    val resolvedKey = resolveNodeMainSessionKey(agentId)
    // Always push into TalkMode so a lazy instance cannot retain the "main" alias.
    talkMode.setMainSessionKey(resolvedKey)
    val changed = updateMainSessionKey(resolvedKey)
    if (update == MainSessionUpdate.Sync && !changed) return resolvedKey
    if (update == MainSessionUpdate.Sync && !operatorConnected) {
      chat.applyMainSessionKey(resolvedKey)
      return resolvedKey
    }
    if (update == MainSessionUpdate.Select) {
      chat.prepareAndSelectMainSessionKey(resolvedKey)
    } else {
      chat.prepareMainSessionKey(resolvedKey)
    }
    if (update != MainSessionUpdate.Prepare) chat.onGatewayConnected(mainSessionBinding(resolvedKey))
    return resolvedKey
  }

  private fun mainSessionBinding(sessionKey: String): MainSessionBinding =
    MainSessionBinding(
      key = sessionKey,
      autoLabel = buildAndroidAppSessionLabel(prefs.displayName.value, identityStore.loadOrCreate().deviceId),
    )

  private fun updateMainSessionKey(sessionKey: String): Boolean =
    synchronized(gatewayDataScopeLock) {
      if (_mainSessionKey.value == sessionKey) return@synchronized false
      // Retire reads before publishing an agent change, including a switch back to the same agent.
      resetLegacyMetadataRefresh()
      modelCatalogRefreshGuard.invalidate()
      modelCatalogRefresh = null
      modelCatalogNeedsStatusRefresh = false
      providerModelCatalogRefreshGuard.invalidate()
      providerModelCatalogRefresh = null
      providerModelCatalogNeedsStatusRefresh = true
      _modelCatalog.value = emptyList()
      _providerModelCatalog.value = emptyList()
      _modelAuthProviders.value = emptyList()
      _providerSignInMethods.value = emptyList()
      _providerModelCatalogRefreshing.value = false
      _providerModelCatalogErrorText.value = null
      _mainSessionKey.value = sessionKey
      if (operatorConnected) {
        refreshModelCatalog()
        refreshProviderModels()
      }
      true
    }

  private fun updateStatus(
    preserveStandalone: Boolean = false,
    update: () -> Unit = {},
  ) {
    synchronized(gatewayStatusLock) {
      update()
      if (!preserveStandalone) gatewayStandaloneDisplay = null
      // Select and publish text plus diagnostics atomically; operator and node callbacks run concurrently.
      val display =
        gatewayRetirementDisplay ?: gatewayStandaloneDisplay ?: gatewayConnectionDisplay(
          operatorConnected = operatorConnected,
          nodeConnected = _nodeConnected.value,
          operatorStatusText = operatorStatusText,
          nodeStatusText = nodeStatusText,
          operatorProblem = operatorConnectionProblem,
          nodeProblem = nodeConnectionProblem,
        )
      _gatewayConnectionDisplay.value =
        display.copy(
          targetStableId = (connectingEndpoint ?: connectedEndpoint)?.stableId,
          nodeConnected = _nodeConnected.value,
        )
      refreshGatewayDiscovery()
    }
  }

  private fun setStandaloneGatewayStatus(
    statusText: String,
    problem: GatewayConnectionProblem? = null,
    operation: GatewayConnectionOperation? = null,
  ) {
    updateStatus(preserveStandalone = true) {
      // Accepted TLS can finish behind a newer UI request; retain its result below that request's progress.
      if (operation == null || gatewayConnectionOperation == null || gatewayConnectionOperation === operation) {
        gatewayRetirementDisplay = null
      }
      gatewayStandaloneDisplay = GatewayConnectionDisplay(operatorConnected, statusText, problem)
    }
  }

  private fun gatewayConnectionProblem(
    error: ErrorShape,
    pauseReconnect: Boolean,
    endpoint: GatewayEndpoint? = connectedEndpoint,
  ): GatewayConnectionProblem {
    val details = error.details
    return GatewayConnectionProblem(
      code = details?.code ?: error.code,
      message = error.message,
      reason = details?.reason,
      requestId = details?.requestId,
      recommendedNextStep = details?.recommendedNextStep,
      pauseReconnect = pauseReconnect || details?.pauseReconnect == true,
      retryable = details?.retryable == true,
      clientMinProtocol = details?.clientMinProtocol,
      clientMaxProtocol = details?.clientMaxProtocol,
      expectedProtocol = details?.expectedProtocol,
      minimumProbeProtocol = details?.minimumProbeProtocol,
      isTailscaleRoute = endpoint?.let { isTailscaleGatewayHost(it.host) } == true,
    )
  }

  private fun resolveMainSessionKey(): String = normalizeMainKey(_mainSessionKey.value)

  private fun launchGatewayRefresh(refresh: suspend () -> Unit) {
    if (mode != NodeRuntimeMode.ScreenshotFixture) scope.launch { refresh() }
  }

  fun refreshModelCatalog() = launchGatewayRefresh { refreshModelCatalogFromGateway() }

  fun refreshProviderModels(refresh: Boolean = false) = launchGatewayRefresh { refreshProviderModelsFromGateway(refresh) }

  fun refreshTalkSetupReadiness() = launchGatewayRefresh { refreshTalkSetupReadinessFromGateway() }

  fun refreshAgents() {
    if (mode == NodeRuntimeMode.ScreenshotFixture || (!operatorConnected && !gatewayMethodCatalogPresent)) return
    val gatewayScope = captureGatewayDataScope() ?: return
    val methods = captureGatewayMethods()
    operatorAgentBootstrapJob?.cancel()
    operatorAgentBootstrapJob = scope.launch { refreshAgentsFromGateway(gatewayScope, methods) }
  }

  fun refreshCronJobs() = launchGatewayRefresh { refreshCronFromGateway() }

  fun loadCronJobDetail(id: String) {
    val detailRequest = cronJobDetailRequestGuard.begin(id) ?: return
    val historyRequest = cronRunHistoryRequestGuard.begin(detailRequest.id) ?: return
    _cronJobDetailState.value = GatewayCronJobDetailState.Loading(detailRequest.id)
    _cronRunHistoryState.value = _cronRunHistoryState.value.loading(historyRequest.id)
    if (mode == NodeRuntimeMode.ScreenshotFixture) {
      applyScreenshotCronDetail(detailRequest = detailRequest, historyRequest = historyRequest)
      return
    }
    scope.launch { loadCronJobDetailFromGateway(detailRequest) }
    scope.launch { loadCronRunHistoryFromGateway(historyRequest) }
  }

  fun refreshCronJobDetail(id: String) {
    cronJobDetailRequestGuard.beginIfCurrent(id) {}?.let { scope.launch { loadCronJobDetailFromGateway(it) } }
  }

  fun refreshCronRunHistory(id: String) {
    val request = cronRunHistoryRequestGuard.begin(id) ?: return
    _cronRunHistoryState.value = _cronRunHistoryState.value.loading(request.id)
    if (mode == NodeRuntimeMode.ScreenshotFixture) {
      publishScreenshotCronHistory(request)
      return
    }
    scope.launch { loadCronRunHistoryFromGateway(request) }
  }

  fun loadOlderCronRuns(id: String) {
    val loaded = (_cronRunHistoryState.value as? GatewayCronRunHistoryState.Loaded)?.takeIf { it.id == id && !it.busy } ?: return
    val offset = loaded.nextOffset ?: return
    val request =
      cronRunHistoryRequestGuard.beginIfCurrent(id) {
        _cronRunHistoryState.value = loaded.loading(id, older = true)
      } ?: return
    scope.launch { loadCronRunHistoryFromGateway(request, offset) }
  }

  fun clearCronJobDetail() {
    cronJobDetailRequestGuard.cancel {
      _cronJobDetailState.value = GatewayCronJobDetailState.Idle
    }
    cronRunHistoryRequestGuard.cancel {
      _cronRunHistoryState.value = GatewayCronRunHistoryState.Idle
    }
  }

  fun dismissCronActionNotice(id: String) {
    val jobId = id.trim().takeIf { it.isNotEmpty() } ?: return
    val notice = _cronActionState.value as? GatewayCronActionState.Notice
    if (notice?.id == jobId) {
      _cronActionState.value = GatewayCronActionState.Idle
    }
  }

  fun runCronJob(id: String) {
    val jobId = id.trim().takeIf { it.isNotEmpty() } ?: return
    if (pendingCronRunRegistry.contains(jobId)) {
      _cronActionState.value =
        GatewayCronActionState.Notice(
          id = jobId,
          message = nativeText("This automation already has a queued run."),
          kind = GatewayCronNoticeKind.Warning,
        )
      return
    }
    launchCronAction(id = jobId, action = GatewayCronAction.Run) { gatewayScope, actionJobId ->
      val response =
        requestGatewayData(
          gatewayScope,
          "cron.run",
          buildJsonObject {
            put("id", JsonPrimitive(actionJobId))
            put("mode", JsonPrimitive("force"))
          }.toString(),
        )
      when (val outcome = parseGatewayCronRunOutcome(json.parseToJsonElement(response).asObjectOrNull())) {
        is GatewayCronRunOutcome.Started -> {
          outcome.runId?.let { runId ->
            val trackingStarted =
              withCurrentGatewayData(gatewayScope) {
                pendingCronRunRegistry.begin(actionJobId, runId) {
                  _pendingCronRunJobIds.value = it
                }
              }
            if (trackingStarted) {
              trackQueuedCronRun(gatewayScope = gatewayScope, jobId = actionJobId, runId = runId)
            }
          }
          CronActionResult(
            message = null,
            kind = GatewayCronNoticeKind.Success,
            refresh = cronRunShouldRefresh(outcome),
          )
        }

        is GatewayCronRunOutcome.Skipped -> {
          val alreadyRunning = outcome.reason == GatewayCronRunSkipReason.AlreadyRunning
          CronActionResult(
            message = if (alreadyRunning) outcome.reason.messageText else nativeText("Manual run didn’t start. \${reason}", outcome.reason.messageText),
            kind = GatewayCronNoticeKind.Warning,
            refresh = cronRunShouldRefresh(outcome),
            runNotStarted = !alreadyRunning,
          )
        }

        GatewayCronRunOutcome.Rejected -> {
          CronActionResult(
            message = nativeText("Manual run didn’t start."),
            kind = GatewayCronNoticeKind.Warning,
            refresh = false,
            runNotStarted = true,
          )
        }

        null -> {
          error("Gateway returned an invalid cron run result.")
        }
      }
    }
  }

  fun setCronJobEnabled(
    id: String,
    enabled: Boolean,
    configRevision: String?,
  ) {
    launchCronAction(
      id = id,
      action = if (enabled) GatewayCronAction.Enable else GatewayCronAction.Disable,
    ) { gatewayScope, jobId ->
      requestGatewayData(
        gatewayScope,
        "cron.update",
        buildJsonObject {
          put("id", JsonPrimitive(jobId))
          configRevision?.let { put("expectedConfigRevision", JsonPrimitive(it)) }
          put(
            "patch",
            buildJsonObject {
              put("enabled", JsonPrimitive(enabled))
            },
          )
        }.toString(),
      )
      CronActionResult(
        message = null,
        kind = GatewayCronNoticeKind.Success,
        refresh = true,
      )
    }
  }

  fun createCronJob(
    job: CronNewJob,
    agentId: String?,
  ) {
    val params = buildCronAddParams(job, agentId)
    launchCronAction(id = NEW_CRON_JOB_ID, action = GatewayCronAction.Create) { gatewayScope, _ ->
      requestGatewayData(gatewayScope, "cron.add", params)
      CronActionResult(message = nativeText("Automation created"), kind = GatewayCronNoticeKind.Success, refresh = true)
    }
  }

  suspend fun loadEffectiveToolNames(agentId: String?): List<String>? {
    val gatewayScope = captureGatewayDataScope() ?: return null
    val sessionKey = chat.homeSessionKey() ?: return null
    return try {
      parseEffectiveToolNames(
        requestGatewayObject(
          gatewayScope,
          "tools.effective",
          buildJsonObject {
            agentId?.let { put("agentId", JsonPrimitive(it)) }
            put("sessionKey", JsonPrimitive(sessionKey))
          }.toString(),
        ),
      )
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      null
    }
  }

  fun updateCronJob(
    original: GatewayCronJobDetail,
    edit: GatewayCronJobEdit,
  ) {
    launchCronAction(id = original.id, action = GatewayCronAction.Save) { gatewayScope, _ ->
      requestGatewayData(
        gatewayScope,
        "cron.update",
        buildCronUpdateParams(original = original, edit = edit),
      )
      CronActionResult(
        message = nativeText("Automation updated."),
        kind = GatewayCronNoticeKind.Success,
        refresh = true,
      )
    }
  }

  fun deleteCronJob(
    id: String,
    configRevision: String?,
  ) {
    launchCronAction(id = id, action = GatewayCronAction.Delete) { gatewayScope, jobId ->
      val current = parseGatewayCronJobDetail(requestGatewayObject(gatewayScope, "cron.get", cronJobGetParams(jobId)))
      if (current?.runningAtMs != null) {
        return@launchCronAction CronActionResult(
          message = nativeText("Wait for the run to finish before deleting this automation."),
          kind = GatewayCronNoticeKind.Warning,
          refresh = true,
        )
      }
      if (configRevision != null && current?.configRevision != configRevision) {
        return@launchCronAction CronActionResult(
          message = nativeText("This automation changed on the gateway. Review the latest version and try again."),
          kind = GatewayCronNoticeKind.Warning,
          refresh = true,
        )
      }

      suspend fun remove(expectedRevision: String?) =
        requestGatewayData(
          gatewayScope,
          "cron.remove",
          buildJsonObject {
            put("id", JsonPrimitive(jobId))
            expectedRevision?.let { put("expectedConfigRevision", JsonPrimitive(it)) }
          }.toString(),
        )

      try {
        remove(configRevision)
      } catch (err: GatewayRequestRejected) {
        val unsupported =
          err.gatewayError.code == "INVALID_REQUEST" &&
            err.gatewayError.message.contains("unexpected property 'expectedConfigRevision'")
        if (configRevision == null || !unsupported) throw err
        remove(null)
      }
      CronActionResult(
        message = nativeText("Automation deleted."),
        kind = GatewayCronNoticeKind.Success,
        refresh = true,
      )
    }
  }

  fun refreshUsage() = launchGatewayRefresh { refreshUsageFromGateway() }

  fun loadUsageReport(query: UsageQuery) = (if (query.agentId == null) usageReportLoader else agentUsageReportLoader).load(query)

  fun clearAgentUsageReport() = agentUsageReportLoader.reset()

  private suspend fun requestUsageReport(paramsJson: String): JsonObject? {
    val gatewayScope = requireNotNull(captureGatewayDataScope())
    return json.parseToJsonElement(requestGatewayData(gatewayScope, "sessions.usage", paramsJson, USAGE_REPORT_TIMEOUT_MS)).asObjectOrNull()
  }

  fun refreshSkills() = launchGatewayRefresh { refreshSkillsFromGateway() }

  fun refreshPlugins() = plugins.refresh()

  fun loadPluginListing(catalogId: String) = plugins.loadListing(catalogId)

  fun setPluginEnabled(
    pluginId: String,
    enabled: Boolean,
  ) = plugins.setEnabled(pluginId, enabled)

  fun dismissPluginChange(pluginId: String) = plugins.dismissChange(pluginId)

  fun installPlugin(catalogId: String) = plugins.install(catalogId)

  fun dismissPluginInstall(catalogId: String) = plugins.dismissInstall(catalogId)

  fun refreshSessionCatalog(agentId: String?) = launchGatewayRefresh { refreshSessionCatalogFromGateway(agentId) }

  fun loadMoreSessionCatalog(catalogId: String) = launchGatewayRefresh { loadMoreSessionCatalogFromGateway(catalogId) }

  suspend fun continueSessionCatalogEntry(entry: SessionCatalogEntry): Boolean {
    if (!sessionCatalogContinueMutex.tryLock()) return false
    return try {
      entry.sessionKey?.let {
        switchChatSession(it, entry.agentId)
        return true
      }
      if (!entry.canContinue) {
        _sessionCatalogState.value =
          _sessionCatalogState.value.copy(errorText = nativeString("This session cannot be continued."))
        return false
      }
      continueSessionCatalogEntryFromGateway(entry)
    } finally {
      sessionCatalogContinueMutex.unlock()
    }
  }

  suspend fun createSessionCatalogEntry(catalogId: String): Boolean {
    retirePendingChatSelection()
    return chat.startNewChatAwait(catalogId = catalogId)
  }

  fun setSkillEnabled(
    skillKey: String,
    enabled: Boolean,
  ) {
    val normalized = skillKey.trim()
    if (normalized.isEmpty()) return
    scope.launch { setSkillEnabledOnGateway(normalized, enabled) }
  }

  fun searchClawHubSkills(query: String) {
    scope.launch { searchClawHubSkillsFromGateway(query) }
  }

  fun openClawHubRelease(skill: GatewayClawHubSkillSummary) {
    val installed =
      skillsState.value.summary
        .orEmpty()
        .clawHubInstall(skill.reference, skill.version)
    if (installed != null) {
      val gatewayScope = captureGatewayDataScope() ?: return
      val release = skill.toRelease(agentId = currentSkillsAgentId(), stage = GatewayClawHubReleaseStage.Installed(auditDetails = null)).copy(version = installed.clawHubInstalledVersion ?: skill.version)
      updateClawHubSkills(gatewayScope) { it.copy(releases = it.releases + (skill.reference to release), openReference = skill.reference) }
      return
    }
    val current = _clawHubSkillSearchState.value.releases[skill.reference]
    val keepsOutcome =
      when (current?.stage) {
        GatewayClawHubReleaseStage.Installing, GatewayClawHubReleaseStage.Unknown -> true
        is GatewayClawHubReleaseStage.Blocked -> skill.version == null || current.version == skill.version
        else -> false
      }
    if (keepsOutcome) {
      showClawHubRelease(skill.reference)
      return
    }
    loadClawHubRelease(skill.toRelease(agentId = currentSkillsAgentId(), stage = GatewayClawHubReleaseStage.Loading))
  }

  fun reloadClawHubRelease() {
    _clawHubSkillSearchState.value.openRelease?.let(::loadClawHubRelease)
  }

  fun closeClawHubRelease() = showClawHubRelease(null)

  private fun showClawHubRelease(reference: String?) {
    synchronized(gatewayDataScopeLock) { _clawHubSkillSearchState.update { it.copy(openReference = reference) } }
  }

  private fun loadClawHubRelease(release: GatewayClawHubRelease) {
    val reviewable = !release.installOnly && "skills.detail" in clawHubSkillMethods.value
    val opened = release.copy(stage = if (reviewable) GatewayClawHubReleaseStage.Loading else GatewayClawHubReleaseStage.Ready)
    val gatewayScope = captureGatewayDataScope() ?: return
    updateClawHubSkills(gatewayScope) { it.copy(releases = it.releases + (release.reference to opened), openReference = release.reference) }
    if (reviewable) scope.launch { reviewClawHubRelease(gatewayScope, opened) }
  }

  internal fun installClawHubRelease(reference: String): Job? {
    val gatewayScope = captureGatewayDataScope() ?: return null
    var claimed: GatewayClawHubRelease? = null
    updateClawHubSkills(gatewayScope) { state ->
      state.update(reference) { release ->
        when (release.stage) {
          GatewayClawHubReleaseStage.Ready, is GatewayClawHubReleaseStage.Failed, is GatewayClawHubReleaseStage.Unverified -> {
            release.copy(stage = GatewayClawHubReleaseStage.Installing).also { claimed = it }
          }

          else -> {
            release
          }
        }
      }
    }
    return claimed?.let { release -> scope.launch { installClawHubReleaseOnGateway(gatewayScope, release) } }
  }

  fun refreshNodesDevices() = launchGatewayRefresh { refreshNodesDevicesFromGateway() }

  internal fun selfDeviceId(): String = identityStore.loadOrCreate().deviceId

  /** The Gateway files the approval request when the node connects, so a paused node has nothing to approve. */
  fun requestNodeAccess() {
    if (!_nodeConnected.value) nodeSession.reconnect()
  }

  fun approveNodeCapabilities(expectedRequestId: String) {
    if (mode == NodeRuntimeMode.ScreenshotFixture) return
    scope.launch {
      nodeApproval.approve(expectedRequestId)
      refreshNodesDevicesFromGateway()
    }
  }

  fun approveDevicePairing(
    requestId: String,
    deviceId: String,
  ) {
    startDevicePairingMutation(
      mutation = GatewayDevicePairingMutation(GatewayDevicePairingAction.Approve, requestId),
      expectedDeviceId = deviceId,
    )
  }

  fun rejectDevicePairing(requestId: String) {
    startDevicePairingMutation(
      mutation = GatewayDevicePairingMutation(GatewayDevicePairingAction.Reject, requestId),
      expectedDeviceId = "",
    )
  }

  fun removePairedDevice(deviceId: String) {
    startDevicePairingMutation(
      mutation = GatewayDevicePairingMutation(GatewayDevicePairingAction.Remove, deviceId),
      expectedDeviceId = deviceId,
    )
  }

  private fun startDevicePairingMutation(
    mutation: GatewayDevicePairingMutation,
    expectedDeviceId: String,
  ) {
    if (mode == NodeRuntimeMode.ScreenshotFixture) return
    if (mutation.targetId.isBlank()) return
    if (mutation.action == GatewayDevicePairingAction.Approve && expectedDeviceId.isBlank()) return
    // Capture the gateway scope at claim time: the ids were validated against the gateway the
    // user is looking at, and a reconnect/switch before the coroutine runs must not let the
    // request (especially Remove, where deviceIds recur across gateways) reach a replacement.
    val gatewayScope = captureGatewayDataScope() ?: return
    synchronized(devicePairingMutationLock) {
      if (_devicePairingMutation.value != null) return
      if (!_devicePairingCapabilities.value.supports(mutation.action)) return
      _devicePairingMutation.value = mutation
    }
    scope.launch {
      mutateDevicePairingOnGateway(gatewayScope, mutation, expectedDeviceId)
    }
  }

  fun refreshExecApprovals() = launchGatewayRefresh { refreshExecApprovalsFromGateway() }

  fun resolveExecApproval(
    id: String,
    decision: String,
  ) {
    val exactId = id.takeIf(::isWellFormedGatewayApprovalId)
    val normalizedDecision = normalizeGatewayExecApprovalDecision(decision)
    if (exactId == null || normalizedDecision == null) return
    scope.launch {
      resolveExecApprovalOnGateway(id = exactId, decision = normalizedDecision)
    }
  }

  internal fun dismissExecApprovalsNotice(expected: GatewayExecApprovalNotice) {
    // A stale banner callback must not clear a replacement publication or overwrite newer rows.
    mutableExecApprovalInbox.update { inbox ->
      if (inbox.notice == expected) inbox.copy(notice = null) else inbox
    }
  }

  fun refreshChannels() = launchGatewayRefresh { refreshChannelsFromGateway() }

  fun refreshHealthLogs() = launchGatewayRefresh { refreshHealthLogsFromGateway() }

  val cameraEnabled: StateFlow<Boolean> = prefs.cameraEnabled
  val locationMode: StateFlow<LocationMode> = prefs.locationMode
  val locationPreciseEnabled: StateFlow<Boolean> = prefs.locationPreciseEnabled
  val manualTls: StateFlow<Boolean> = prefs.manualTls

  /** Clears setup credentials plus paired device tokens for both Android gateway roles. */
  suspend fun resetGatewaySetupAuth(stableId: String): Boolean =
    advanceGatewayLifecycleIntent().let { intent ->
      gatewaySwitchMutex.withLock {
        if (intent != gatewayLifecycleIntentSeq.get()) false else resetGatewaySetupAuthLocked(stableId, gatewayLifecycleIntent(intent))
      }
    }

  private suspend inline fun withGatewayAuthReset(block: () -> Boolean): Boolean {
    val connectOperationsDrained =
      synchronized(gatewayAuthLifecycleLock) {
        if (gatewayAuthResetInProgress) return false
        gatewayAuthResetInProgress = true
        gatewayConnectOperationsDrained
      }
    return try {
      connectOperationsDrained.await()
      block()
    } finally {
      synchronized(gatewayAuthLifecycleLock) { gatewayAuthResetInProgress = false }
      requestBackgroundGatewayReconciliation()
    }
  }

  private suspend fun resetGatewaySetupAuthLocked(
    stableId: String,
    isCurrent: () -> Boolean,
    keepCommittedLogin: Boolean = false,
  ): Boolean {
    return withGatewayAuthReset {
      disconnectSecondaryGatewayConnection(stableId)?.disconnectAndJoin()
      if (connectedEndpoint?.stableId == stableId) {
        disconnectAndJoin()
      }
      drainIdleGatewaySessionTails()
      if (!isCurrent()) return false
      // A deliberate disconnect retains reconnect ownership. Authentication replacement does not.
      sideChats.retire()
      chat.onGatewayScopeChanging(retireRunState = true)
      // Replacing authentication retires the old identity even when the endpoint is unchanged.
      // Purge only that gateway; ordinary switches retain every gateway's offline state.
      val cacheCleared =
        runCatching {
          clearGatewayChat(stableId)
        }.onFailure { err ->
          Log.e("OpenClawRuntime", "Failed to purge gateway chat data before auth reset", err)
          setStandaloneGatewayStatus("Failed: couldn't clear offline chat data. Retry sign out.")
        }.isSuccess
      if (!cacheCleared) return false
      synchronized(gatewayLifecycleIntentLock) {
        if (!isCurrent()) return false
        if (!keepCommittedLogin) prefs.clearGatewayCredentials(stableId)
        clearAppearancePreferenceOwner(stableId)
        deviceAuthStore.clearGateway(stableId)
        true
      }
    }
  }

  val lastDiscoveredStableId: StateFlow<String> = prefs.lastDiscoveredStableId
  val pairedGateways: StateFlow<List<GatewayRegistryEntry>> = prefs.gatewayRegistry.entries
  val activeGatewayStableId: StateFlow<String?> = prefs.gatewayRegistry.activeStableId
  val connectedGatewayStableIds: StateFlow<List<String>> = prefs.gatewayRegistry.connectedStableIds
  val installedAppsSharingEnabled: StateFlow<Boolean> = prefs.installedAppsSharingEnabled

  @Volatile private var didAutoConnect = false
  private var gatewayDiscoveryConsumers = 0

  @Volatile private var preferredGatewayReconnectSuppressed = initialReconnectSuppressed

  @Volatile private var secondaryGatewayConnectionsEnabled = !initialReconnectSuppressed

  private fun applyScreenshotFixture() {
    check(BuildConfig.DEBUG) { "Android screenshot fixtures require a debug build" }
    _serverName.value = "OpenClaw Gateway"
    _remoteAddress.value = "Mac Studio on local network"
    _gatewayVersion.value = BuildConfig.VERSION_NAME
    replaceGatewayMethods(
      buildSet {
        add(GatewayMethod.DesktopObserve.rawValue)
        add(GatewayMethod.SessionReactionsList.rawValue)
        add(GatewayMethod.SessionReactionsSet.rawValue)
        if (AndroidScreenshotFixture.attentionEnabled) {
          addAll(listOf("approval.get", "approval.resolve", "exec.approval.list", "plugin.approval.list", "openclaw.approval.list"))
        }
        if (screenshotBranchesEnabled) {
          add("sessions.branches.list")
          add("sessions.branches.switch")
        }
      },
    )
    replaceGatewayCapabilities(setOf(SESSION_UNREAD_ACK_CAPABILITY))
    _gatewayControlPage.value =
      GatewayControlPage(
        baseUrl = AndroidScreenshotFixture.controlUiBaseUrl,
        tlsFingerprintSha256 = null,
        browserFocusAvailable = AndroidScreenshotFixture.browserFocusAvailable,
      )
    updateGatewayDefaultAgentId("main")
    _gatewayAgents.value = AndroidScreenshotFixture.agents
    _modelCatalog.value = AndroidScreenshotFixture.models
    _providerModelCatalog.value = AndroidScreenshotFixture.models
    _modelAuthProviders.value = AndroidScreenshotFixture.providers
    _talkSetupReadiness.value =
      GatewayTalkSetupReadiness(
        realtimeTalk = GatewayTalkSetupState.Ready(GatewayTalkProvider("openai", "OpenAI")),
      )
    _cronStatus.value =
      GatewayCronStatus(
        enabled = true,
        jobs = 1,
        nextWakeAtMs = 1_783_641_600_000,
        loaded = true,
      )
    _cronJobs.value = parseScreenshotCronJobs()
    _operatorScopes.value = listOf(OperatorAdminScope)
    chat.setReactionAccess(
      ChatReactionAccess(role = "operator", scopes = setOf(OperatorAdminScope), sessionCap = "write", viewerId = "screenshot-viewer"),
    )
    systemAgentChatSupported.value = true
    _nodesDevicesSummary.value = AndroidScreenshotFixture.nodes
    channelsSummary.update { it.copy(summary = AndroidScreenshotFixture.channels) }
    _nodeCapabilityApproval.value = GatewayNodeCapabilityApproval.Approved
    _mainSessionKey.value = AndroidScreenshotFixture.mainSessionKey
    chat.applyMainSessionKey(AndroidScreenshotFixture.mainSessionKey)
    updateStatus {
      operatorConnected = true
      operatorStatusText = "Connected"
      _nodeConnected.value = true
      nodeStatusText = "Connected"
      operatorConnectionProblem = null
      nodeConnectionProblem = null
    }
    systemAgentChatController.refresh(startIfNeeded = false)
    chat.refreshSessions(limit = 20)
    if (AndroidScreenshotFixture.attentionEnabled) {
      connectedEndpoint = GatewayEndpoint(AndroidScreenshotFixture.gatewayId, "Screenshot fixture", "127.0.0.1", 18789)
      val pending = json.parseToJsonElement(screenshotRequester("question.list", "{}")).asObjectOrNull()?.get("questions") as? JsonArray
      pending?.forEach { chat.handleGatewayEvent("question.requested", it.toString()) }
      scope.launch { refreshExecApprovalsFromGateway() }
    }
  }

  private fun parseScreenshotCronJobs(): List<GatewayCronJobSummary> {
    // Screenshot mode parses gateway-shaped fixtures so UI navigation covers the live data contract.
    val list =
      json
        .parseToJsonElement(screenshotRequester("cron.list", null))
        .asObjectOrNull()
    return parseCronJobs(list?.get("jobs") as? JsonArray)
  }

  private fun applyScreenshotCronDetail(
    detailRequest: CronJobDetailRequest,
    historyRequest: CronJobDetailRequest,
  ) {
    val detail =
      json
        .parseToJsonElement(screenshotRequester("cron.get", cronJobGetParams(detailRequest.id)))
        .asObjectOrNull()
        ?.let(::parseGatewayCronJobDetail)
        ?.takeIf { it.id == detailRequest.id }
    cronJobDetailRequestGuard.publishIfCurrent(detailRequest) {
      _cronJobDetailState.value =
        detail?.let(GatewayCronJobDetailState::Loaded)
          ?: GatewayCronJobDetailState.Error(detailRequest.id, GatewayCronJobDetailFailure.Failed)
    }
    publishScreenshotCronHistory(historyRequest)
  }

  private fun publishScreenshotCronHistory(request: CronJobDetailRequest) {
    val history =
      json
        .parseToJsonElement(screenshotRequester("cron.runs", cronJobGetParams(request.id)))
        .asObjectOrNull()
    cronRunHistoryRequestGuard.publishIfCurrent(request) {
      _cronRunHistoryState.value = _cronRunHistoryState.value.withPage(request.id, parseGatewayCronRunPage(history))
    }
  }

  init {
    for (origin in browserSessions?.interruptedCleanups().orEmpty()) {
      val target = origin.toHttpUrlOrNull() ?: continue
      scope.launch {
        try {
          signOutBrowserSession(target, retry = true)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          setStandaloneGatewayStatus("Failed: couldn't clear offline gateway data. Retry sign out.")
        }
      }
    }
    if (mode == NodeRuntimeMode.Live) {
      if (initialForeground && prefs.voiceMicEnabled.value) {
        setVoiceCaptureMode(VoiceCaptureMode.ManualMic, persistManualMic = false)
      } else if (!initialForeground && prefs.voiceMicEnabled.value) {
        // Process recovery without an Activity must not revive microphone capture.
        prefs.setVoiceMicEnabled(false)
      }

      synchronized(gatewayStatusLock) { refreshGatewayDiscovery() }
      scope.launch(Dispatchers.Default) {
        gateways.collect { list ->
          seedLastDiscoveredGateway(list)
          autoConnectIfNeeded()
          resumePendingForegroundReconnect()
        }
      }
      scope.launch(Dispatchers.Default) {
        combine(gateways, gatewayConnectionDisplay, gatewayConnectionHandoff, isForeground) { _, _, _, _ ->
          synchronized(gatewayLifecycleIntentLock) { rediscoveredRetry() }
        }.distinctUntilChanged().collectLatest { retry ->
          val (connection, candidate) = retry ?: return@collectLatest
          var attempt = 0
          var probe = tlsProbeRunner.probe(candidate.host, candidate.port)
          while (probe.fingerprintSha256 == null) {
            delay(gatewayReconnectDelayMs(++attempt))
            if (synchronized(gatewayLifecycleIntentLock) { rediscoveredRetry() } != retry) return@collectLatest
            probe = tlsProbeRunner.probe(candidate.host, candidate.port)
          }
          if (!probe.matchesPin(connection.tls?.expectedFingerprint)) return@collectLatest
          launchGatewayLifecycle {
            if (rediscoveredRetry() != retry) return@launchGatewayLifecycle
            connectWithAuth(candidate, connection.auth) { connectedEndpoint = candidate }
          }
        }
      }
      scope.launch(Dispatchers.Default) {
        combine(
          prefs.gatewayRegistry.entries,
          prefs.gatewayRegistry.connectedStableIds,
          prefs.gatewayRegistry.activeStableId,
          gateways,
          backgroundGatewayReconciliations.consumeAsFlow().onStart { emit(Unit) },
        ) { _, _, _, _, _ -> Unit }
          .collect {
            ensureActive()
            synchronized(gatewayStatusLock) { refreshGatewayDiscovery() }
            reconcileBackgroundGatewayFleet()
          }
      }
    } else {
      applyScreenshotFixture()
    }

    if (mode == NodeRuntimeMode.Live) {
      invalidateVoiceWakeWordsForGateway()
      scope.launch {
        mobileUiHandler.isConnected.collect { connected ->
          if (connected == lastMobileUiConnected) return@collect
          lastMobileUiConnected = connected
          refreshAcceptedGatewayConnection()
        }
      }
    }
    reconcileVoiceWakeCaptureSuppression()
    voiceWakeManager.setForeground(initialForeground)
    voiceWakeManager.setEnabled(prefs.voiceWakeEnabled.value)
    scope.launch {
      combine(micCapture.micCooldown, talkMode.audioRetirement.completion, micCapture.audioRetirement.completion) { _, talk, mic ->
        talk to mic
      }.collectLatest { (talk, mic) ->
        reconcileVoiceWakeCaptureSuppression()
        // Completion wakes the projection; failed/cancelled retirement remains suppressed.
        talk.join()
        mic.join()
        reconcileVoiceWakeCaptureSuppression()
      }
    }

    scope.launch {
      chat.modelCatalog.drop(1).distinctUntilChanged().collect {
        // Chat metadata arrives after the connection event. Invalidate the Watch snapshot so
        // its Home model picker cannot stay empty until the user refreshes manually.
        if (operatorSession.isReady()) wearProxyBridge()?.publishResync()
      }
    }
  }

  /** Keeps discovery available for a visible browser, including while another Gateway is connected. */
  suspend fun discoverGateways(): Nothing {
    synchronized(gatewayStatusLock) {
      gatewayDiscoveryConsumers++
      refreshGatewayDiscovery()
    }
    try {
      awaitCancellation()
    } finally {
      synchronized(gatewayStatusLock) {
        gatewayDiscoveryConsumers--
        refreshGatewayDiscovery()
      }
    }
  }

  /** Asks the network again, because one continuous scan can miss a Gateway that was asleep when it started. */
  fun rescanGateways() {
    synchronized(gatewayStatusLock) {
      discovery.setActive(false)
      refreshGatewayDiscovery()
    }
  }

  private fun refreshGatewayDiscovery() {
    // Sticky-service recovery must resolve its saved route without reviving foreground capabilities.
    val recoveringDiscoveredGateway =
      !preferredGatewayReconnectSuppressed && !didAutoConnect && gatewayLifecycleIntentSeq.get() == 0L &&
        prefs.gatewayRegistry.activeEntry()?.kind == GatewayRegistryEntryKind.DISCOVERED
    // Enabled secondary Gateways can appear after the focused connection is already established.
    val discoveringSecondaryGateway =
      currentBackgroundGatewayStableIds().any { stableId ->
        prefs.gatewayRegistry.entries.value
          .any { it.stableId == stableId && it.kind == GatewayRegistryEntryKind.DISCOVERED }
      }
    val disconnected = !gatewayConnectionDisplay.value.isConnected && !_nodeConnected.value
    discovery.setActive(
      mode == NodeRuntimeMode.Live &&
        (
          recoveringDiscoveredGateway ||
            (
              _isForeground.value &&
                (gatewayDiscoveryConsumers > 0 || discoveringSecondaryGateway || disconnected)
            )
        ),
    )
  }

  /** Updates foreground state and triggers reconnect/presence behavior on app visibility changes. */
  fun setForeground(value: Boolean) {
    val visibilityChanged =
      synchronized(gatewayLifecycleIntentLock) {
        (_isForeground.value != value).also {
          _isForeground.value = value
          if (!value) {
            pendingForegroundReconnectId = null
            disconnectSecondaryGatewayConnections()
          }
          requestBackgroundGatewayReconciliation()
        }
      }
    synchronized(gatewayStatusLock) { refreshGatewayDiscovery() }
    voiceWakeManager.setForeground(value)
    if (mode == NodeRuntimeMode.ScreenshotFixture) return
    if (visibilityChanged) {
      scope.launch {
        syncSessionObserverVisibility()
      }
    }
    if (!value) {
      voiceLifecycleEpoch.incrementAndGet()
    }
    if (value) {
      refreshNodePermissionSurface()
      refreshVoiceWakeCapabilitySurfaceIfChanged()
      if (visibilityChanged) {
        operatorSession.checkConnectionOnForeground()
        nodeSession.checkConnectionOnForeground()
      }
      reconnectPreferredGatewayOnForeground(waitForDiscovery = visibilityChanged)
      scope.launch {
        refreshExecApprovalsFromGateway()
      }
    } else {
      stopMessageSpeech()
      stopActiveVoiceSession()
      publishNodePresenceAliveBeacon(NodePresenceAliveBeacon.Trigger.Background, throttleRecentSuccess = true)
    }
  }

  private fun startNodeHostStatsReporting() {
    nodeHostStatsJob?.cancel()
    nodeHostStatsJob = null
    val gatewayId = nodeSession.currentEndpointStableId() ?: return
    nodeHostStatsJob =
      scope.launch {
        var loggedFailure = false
        while (isActive && _nodeConnected.value) {
          val sent =
            try {
              nodeSession.sendNodeEventForEndpoint(
                expectedEndpointStableId = gatewayId,
                event = NodeHostStatsReporter.EVENT_NAME,
                payloadJson = NodeHostStatsReporter.makePayloadJson(NodeHostStatsReporter.sample(appContext)),
                // This job owns the shared limit for sampling and transport warnings.
                logFailure = false,
              )
            } catch (err: CancellationException) {
              throw err
            } catch (_: Exception) {
              false
            }
          if (!sent && !loggedFailure) {
            Log.w("OpenClawNode", "node.host.stats could not be published")
            loggedFailure = true
          }
          delay(NodeHostStatsReporter.INTERVAL_MS)
        }
      }
  }

  private fun publishNodePresenceAliveBeacon(
    trigger: NodePresenceAliveBeacon.Trigger,
    throttleRecentSuccess: Boolean = false,
  ) {
    val gatewayId = connectedEndpoint?.stableId ?: return
    scope.launch {
      sendNodePresenceAliveBeacon(
        gatewayId = gatewayId,
        trigger = trigger,
        throttleRecentSuccess = throttleRecentSuccess,
      )
    }
  }

  private suspend fun sendNodePresenceAliveBeacon(
    gatewayId: String,
    trigger: NodePresenceAliveBeacon.Trigger,
    throttleRecentSuccess: Boolean,
  ) {
    if (!_nodeConnected.value) return
    val nowMs = System.currentTimeMillis()
    if (
      throttleRecentSuccess &&
      NodePresenceAliveBeacon.shouldSkipRecentSuccess(
        nowMs = nowMs,
        lastSuccessAtMs = nodePresenceAliveLastSuccessAtMs,
      )
    ) {
      return
    }

    val client = connectionManager.buildClientInfo(clientMode = "node")
    val payloadJson =
      NodePresenceAliveBeacon.makePayloadJson(
        trigger = trigger,
        sentAtMs = nowMs,
        displayName = client.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: "Android",
        version = client.version,
        platform = NodePresenceAliveBeacon.androidPlatformMetadata(),
        deviceFamily = client.deviceFamily,
        modelIdentifier = client.modelIdentifier,
      )
    val result =
      nodeSession.sendNodeEventDetailedForEndpoint(
        expectedEndpointStableId = gatewayId,
        event = NodePresenceAliveBeacon.EVENT_NAME,
        payloadJson = payloadJson,
      )
    if (!result.ok) return
    val response = NodePresenceAliveBeacon.decodeResponse(result.payloadJson)
    if (response?.handled == true) {
      nodePresenceAliveLastSuccessAtMs = nowMs
    } else {
      Log.d(
        "OpenClawNode",
        "node.presence.alive not handled: ${NodePresenceAliveBeacon.sanitizeReasonForLog(response?.reason)}",
      )
    }
  }

  private fun seedLastDiscoveredGateway(list: List<GatewayEndpoint>) {
    if (list.isEmpty() || lastDiscoveredStableId.value.trim().isNotEmpty()) return
    prefs.setLastDiscoveredStableId(list.first().stableId)
  }

  private fun currentBackgroundGatewayStableIds(): List<String> =
    backgroundGatewayStableIds(
      entries = prefs.gatewayRegistry.entries.value,
      connectedIds = prefs.gatewayRegistry.connectedStableIds.value,
      activeId = prefs.gatewayRegistry.activeStableId.value,
      foreground = _isForeground.value && secondaryGatewayConnectionsEnabled,
    )

  private fun requestBackgroundGatewayReconciliation() {
    backgroundGatewayReconciliations.trySend(Unit)
  }

  private suspend fun reconcileBackgroundGatewayFleet() =
    gatewaySwitchMutex.withLock {
      // Wait for auth replacement before planning; a notification during reset must not be lost.
      // Secure-store reads stay outside the lifecycle monitor so Stop can retire this admission.
      val intent = gatewayLifecycleIntent()
      runGatewayConnectOperation {
        val entries = prefs.gatewayRegistry.entries.value
        val plan =
          backgroundGatewayFleetPlan(
            entries = entries,
            connectedIds = prefs.gatewayRegistry.connectedStableIds.value,
            activeId = prefs.gatewayRegistry.activeStableId.value,
            foreground = _isForeground.value && secondaryGatewayConnectionsEnabled,
            existingStableIds = secondaryOperatorSessions.keys.toList(),
          ) { resolveRegistryEndpoint(it) }
        synchronized(gatewayLifecycleIntentLock) {
          if (intent()) {
            val desiredIds = currentBackgroundGatewayStableIds()
            plan.disconnectStableIds.filterNot(desiredIds::contains).forEach { disconnectSecondaryGatewayConnection(it) }
          }
        }
        for ((stableId, endpoint) in plan.resolvedEndpoints) {
          val retained = secondaryOperatorSessions[stableId]
          if (retained?.proxyReconnectPaused == true || retained?.endpoint == endpoint) continue
          // A retained session may still be saving an accepted hello. Drain it before reading
          // auth for its replacement, or the older write can overwrite the replacement token.
          disconnectSecondaryGatewayConnection(stableId)?.disconnectAndJoin()
          val entry = entries.first { it.stableId == stableId }
          val auth = resolveGatewayConnectAuth(endpoint)
          val storedOperatorEntry = loadStoredRoleDeviceAuthEntry(endpoint, "operator")
          val operatorAuth = resolveOperatorSessionConnectAuth(auth, storedOperatorEntry?.token)
          val options = operatorConnectOptions(auth, storedOperatorEntry)
          val tls = connectionManager.resolveTlsParams(endpoint)
          synchronized(gatewayLifecycleIntentLock) {
            val currentEntry =
              prefs.gatewayRegistry.entries.value
                .firstOrNull { it.stableId == stableId }
            if (!intent() || stableId !in currentBackgroundGatewayStableIds() || entry != currentEntry ||
              (entry.kind == GatewayRegistryEntryKind.DISCOVERED && endpoint !in gateways.value)
            ) {
              return@synchronized
            }
            if (secondaryOperatorSessions[stableId]?.proxyReconnectPaused == true) return@synchronized
            if (operatorAuth == null) {
              disconnectSecondaryGatewayConnection(stableId)
              return@synchronized
            }
            // A drained predecessor never supplies callbacks for this admission.
            val session =
              run {
                lateinit var created: GatewaySession
                created =
                  GatewaySession(
                    scope = scope,
                    identityStore = identityStore,
                    deviceAuthStore = deviceAuthStore,
                    onConnected = {
                      val publication = secondaryOperatorSessions[stableId]
                      if (publication?.session === created && publication.endpoint != null) {
                        // Session callbacks hold session locks; dispatch before acquiring the runtime owner.
                        scope.launch {
                          synchronized(gatewayLifecycleIntentLock) {
                            if (secondaryOperatorSessions[stableId] === publication && publication.session === created &&
                              stableId in currentBackgroundGatewayStableIds() &&
                              resolveGatewaySwitchEndpoint(stableId) == publication.endpoint
                            ) {
                              prefs.gatewayRegistry.markConnected(stableId, System.currentTimeMillis())
                            }
                          }
                        }
                      }
                    },
                    onDisconnected = {},
                    onConnectFailure = { error, paused ->
                      val publication = secondaryOperatorSessions[stableId]
                      if (publication?.session === created && publication.endpoint != null && paused) {
                        scope.launch {
                          synchronized(gatewayLifecycleIntentLock) {
                            if (secondaryOperatorSessions[stableId] === publication && publication.session === created &&
                              stableId in currentBackgroundGatewayStableIds() &&
                              resolveGatewaySwitchEndpoint(stableId) == publication.endpoint &&
                              (error.code.startsWith("PROXY_") || prefs.hasGatewayProxyCredentials(stableId))
                            ) {
                              secondaryOperatorSessions[stableId] = publication.copy(proxyReconnectPaused = true)
                            }
                          }
                        }
                      }
                    },
                    // Only the focused runtime owns node commands and UI state.
                    onEvent = { event, payload ->
                      if (event == "chat") {
                        val chat = parseJsonParamsObject(payload)
                        if (chat != null && isWearNotificationReplyTerminal(chat.nonBlankString("runId"), chat.nonBlankString("state"))) {
                          wearProxyBridge()?.publishChat(chat, gatewayRoute = wearSha256Hex(stableId))
                        }
                      }
                    },
                    customHeadersProvider = prefs::loadGatewayCustomHeaders,
                    ingressAuthorizationProvider = ::gatewayIngressAuthorization,
                  )
                created
              }
            secondaryOperatorSessions[stableId] = SecondaryOperatorRuntime(endpoint, session)
            session.connect(endpoint, operatorAuth.token, operatorAuth.bootstrapToken, operatorAuth.password, options, tls)
          }
        }
      }
    }

  private fun resolveRegistryEndpoint(entry: GatewayRegistryEntry): GatewayEndpoint? {
    return when (entry.kind) {
      GatewayRegistryEntryKind.MANUAL -> {
        manualGatewayEndpoint(entry)
      }

      GatewayRegistryEntryKind.DISCOVERED -> {
        val endpoint = gateways.value.firstOrNull { it.stableId == entry.stableId } ?: return null
        val storedFingerprint = prefs.loadGatewayTlsFingerprint(endpoint.stableId)?.trim().orEmpty()
        endpoint.takeIf { storedFingerprint.isNotEmpty() }
      }
    }
  }

  private fun resolvePreferredGatewayEndpoint(): GatewayEndpoint? {
    val entry = prefs.gatewayRegistry.activeEntry() ?: return null
    return resolveRegistryEndpoint(entry)
  }

  internal suspend fun switchToGateway(
    stableId: String,
    isCurrent: () -> Boolean = { true },
    reviewed: GatewayEndpoint? = null,
  ): GatewayTargetSelection {
    // A confirmed address holds until the connection starts; anything else would reach a Gateway nobody approved.
    fun moved() = reviewed != null && !matchesGatewayProxyEditDestination(reviewed)
    val intent =
      synchronized(gatewayLifecycleIntentLock) {
        if (!isCurrent()) return GatewayTargetSelection.Retired
        // Unavailable notifications must not retire another caller's valid switch.
        if (resolveGatewaySwitchEndpoint(stableId) == null || moved()) return GatewayTargetSelection.Unavailable
        // Selecting an unchanged attempt must not retire its pending credential handoff.
        if (isCurrentConnectAttempt(connectAttemptSeq.get()) &&
          (connectedEndpoint?.stableId == stableId || connectingEndpoint?.stableId == stableId)
        ) {
          return selectedGatewayTarget()
        }
        beginGatewayReplacementOperation(isCurrent) ?: return GatewayTargetSelection.Retired
      }
    try {
      return gatewaySwitchMutex.withLock {
        val endpoint =
          synchronized(gatewayLifecycleIntentLock) {
            if (!intent()) return@withLock GatewayTargetSelection.Retired
            // Registry/discovery can change while another switch owns the mutex.
            if (moved()) return@withLock GatewayTargetSelection.Unavailable
            (resolveGatewaySwitchEndpoint(stableId) ?: return@withLock GatewayTargetSelection.Unavailable).also {
              resumeSecondaryProxyConnectionLocked(stableId)
            }
          }
        if (!connectGatewayLocked(endpoint, explicitAuth = null, intent = intent)) return@withLock GatewayTargetSelection.Retired
        synchronized(gatewayLifecycleIntentLock) {
          if (intent()) selectedGatewayTarget() else GatewayTargetSelection.Retired
        }
      }
    } finally {
      finishGatewayConnectionOperation(intent, unlessHandedOff = true)
    }
  }

  private fun resolveGatewaySwitchEndpoint(stableId: String): GatewayEndpoint? =
    prefs.gatewayRegistry.entries.value
      .firstOrNull { it.stableId == stableId }
      ?.let { resolveGatewaySwitchEndpoint(it, gateways.value) }

  internal fun resolveGatewaySwitchEndpoint(
    entry: GatewayRegistryEntry,
    discovered: List<GatewayEndpoint>,
  ): GatewayEndpoint? {
    val stableId = entry.stableId
    // An accepted target survives a disappearing discovery advertisement.
    return connectedEndpoint?.takeIf { it.stableId == stableId }
      ?: connectingEndpoint?.takeIf { it.stableId == stableId }
      ?: when (entry.kind) {
        GatewayRegistryEntryKind.MANUAL -> manualGatewayEndpoint(entry)
        GatewayRegistryEntryKind.DISCOVERED -> discovered.firstOrNull { it.stableId == stableId }
      }
  }

  private fun selectedGatewayTarget(): GatewayTargetSelection {
    val attempt = acceptedConnectAttempt.value ?: return GatewayTargetSelection.Retired
    return GatewayTargetSelection.Selected(
      isCurrent = { isCurrentConnectAttempt(attempt.id) },
      awaitReady = { awaitConnectedGateway(attempt) },
      selectSession = { sessionKey, agentId, callerIsCurrent ->
        // Gateway replacement and chat selection cannot interleave between owner validation and commit.
        synchronized(gatewayLifecycleIntentLock) {
          synchronized(gatewayDataScopeLock) {
            if (!callerIsCurrent() || !isCurrentConnectAttempt(attempt.id)) {
              false
            } else {
              applyChatSessionSelection(sessionKey, agentId)
              true
            }
          }
        }
      },
    )
  }

  fun setGatewayConnectionEnabled(
    stableId: String,
    enabled: Boolean,
  ) = synchronized(gatewayLifecycleIntentLock) {
    if (enabled) {
      secondaryGatewayConnectionsEnabled = true
      resumeSecondaryProxyConnectionLocked(stableId)
    }
    prefs.gatewayRegistry.setConnectionEnabled(stableId, enabled)
    if (!enabled) disconnectSecondaryGatewayConnection(stableId)
    requestBackgroundGatewayReconciliation()
  }

  suspend fun connectSwitchingGateway(
    endpoint: GatewayEndpoint,
    explicitAuth: GatewayConnectAuth? = null,
    isCurrent: () -> Boolean = { true },
  ): Boolean {
    val intent = beginGatewayReplacementOperation(isCurrent) ?: return false
    synchronized(gatewayLifecycleIntentLock) {
      if (intent()) resumeSecondaryProxyConnectionLocked(endpoint.stableId)
    }
    return connectGateway(endpoint, explicitAuth, intent)
  }

  internal suspend fun configureGatewayAndConnect(
    endpoint: GatewayEndpoint,
    explicitAuth: GatewayConnectAuth?,
    operation: GatewayConnectionOperation,
    replaceAuth: Boolean,
    changeProxy: Boolean = false,
    proxyCredentials: GatewayProxyCredentials? = null,
    setupTlsFingerprint: String? = null,
    clearComposer: suspend () -> Unit,
    persistConfig: (saveGatewayLogin: Boolean) -> Unit,
  ): Boolean {
    val intent = beginGatewayReplacementOperation(operation) ?: return false
    return connectGateway(endpoint, explicitAuth, intent) {
      val stableId = endpoint.stableId
      val leavingBrowser = (changeProxy || !endpoint.tlsEnabled) && hasBrowserAccount(stableId)
      val retirePending = !endpoint.tlsEnabled || (replaceAuth && operation.browserTarget == null)
      val keepDirect =
        endpoint.tlsEnabled && operation.browserTarget == null &&
          pairedGateways.value.any { it.stableId == stableId && !it.tls } && prefs.usesBrowserIdentity(stableId)
      val saveProxy = changeProxy || leavingBrowser || keepDirect
      val changingProxy = saveProxy || (retirePending && browserSessions?.isPending(stableId) == true)
      if (changingProxy && (connectedEndpoint?.stableId == stableId || connectingEndpoint?.stableId == stableId)) {
        drainPrimaryGatewaySessions()
      }
      if (!intent()) return@connectGateway false
      if (saveProxy) {
        val setup = if (leavingBrowser && replaceAuth) GatewayCredentials(explicitAuth?.token, explicitAuth?.bootstrapToken, explicitAuth?.password, setupTlsFingerprint) else null
        val saved = saveProxyChange(endpoint, proxyCredentials, leavingBrowser, setup, { clearComposer() }, operation)
        if (!operation() || !persistGatewayConfigOrReportFailure { check(saved == GatewayProxySaveResult.SAVED) }) return@connectGateway false
      } else if (changingProxy) {
        cancelPendingBrowserLogin(stableId)
      }
      if (replaceAuth && !leavingBrowser) {
        if (!resetGatewaySetupAuthLocked(stableId, operation)) return@connectGateway false
        clearComposer()
      }
      synchronized(gatewayLifecycleIntentLock) {
        if (!operation()) return@synchronized false
        if (!persistGatewayConfigOrReportFailure { persistConfig(replaceAuth && !leavingBrowser) }) return@synchronized false
        resumeSecondaryProxyConnectionLocked(endpoint.stableId)
        true
      }
    }
  }

  private fun persistGatewayConfigOrReportFailure(persistConfig: () -> Unit): Boolean {
    val message =
      try {
        persistConfig()
        return true
      } catch (_: IllegalArgumentException) {
        "Could not save proxy login. Confirm the HTTPS destination and try again."
      } catch (_: IllegalStateException) {
        "Could not save proxy login. Check secure storage and existing proxy headers, then try again."
      }
    setStandaloneGatewayStatus(
      message,
      GatewayConnectionProblem(
        code = "PROXY_AUTH_SAVE_FAILED",
        message = message,
        reason = null,
        requestId = null,
        recommendedNextStep = null,
        pauseReconnect = true,
        retryable = false,
      ),
    )
    return false
  }

  private suspend fun connectGateway(
    endpoint: GatewayEndpoint,
    explicitAuth: GatewayConnectAuth?,
    intent: GatewayConnectionOperation,
    prepare: suspend () -> Boolean = { true },
  ): Boolean = gatewaySwitchMutex.withLock { connectGatewayLocked(endpoint, explicitAuth, intent, prepare) }

  private suspend fun connectGatewayLocked(
    endpoint: GatewayEndpoint,
    explicitAuth: GatewayConnectAuth?,
    intent: GatewayConnectionOperation,
    prepare: suspend () -> Boolean = { true },
  ): Boolean {
    try {
      if (!drainGatewayConnectionsForConnect(endpoint, intent)) return false
      if (!prepare()) return false
      // The first WebView query can wait for the main thread, which can itself be waiting for this lock.
      inlineWidgetsAvailable.value
      synchronized(gatewayLifecycleIntentLock) {
        if (!intent()) return false
        if (prefs.gatewayRegistry.entries.value
            .any { it.stableId == endpoint.stableId }
        ) {
          prefs.gatewayRegistry.setActive(endpoint.stableId)
        }
        beginConnect(endpoint, resolveGatewayConnectAuth(endpoint, explicitAuth), intent)
      }
      return intent()
    } finally {
      finishGatewayConnectionOperation(intent, unlessHandedOff = true)
      // A superseded promotion may already have retired an enabled secondary.
      requestBackgroundGatewayReconciliation()
    }
  }

  private fun autoConnectIfNeeded() {
    if (preferredGatewayReconnectSuppressed) return
    if (didAutoConnect) return
    if (gatewayConnectionDisplay.value.isConnected) return
    val endpoint = resolvePreferredGatewayEndpoint() ?: return
    // Only attempt the stored preferred gateway once per runtime lifetime; users
    // can still reconnect explicitly from the UI after a failed auto attempt.
    didAutoConnect = true
    // Cold-start fallback only: discovery can emit late, so atomically claim the very first
    // lifecycle intent. If any explicit connect/disconnect/switch intent already exists, stand
    // down permanently instead of overriding the user's decision with a stale auto-connect.
    if (!gatewayLifecycleIntentSeq.compareAndSet(0L, 1L)) return
    requestBackgroundGatewayReconciliation()
    val operation =
      synchronized(gatewayLifecycleIntentLock) {
        if (gatewayLifecycleIntentSeq.get() != 1L) return
        createGatewayConnectionOperation(gatewayLifecycleIntent(1L))
      }
    launchConnect(endpoint, explicitAuth = null, intent = operation)
  }

  private fun reconnectPreferredGatewayOnForeground(waitForDiscovery: Boolean) =
    synchronized(gatewayLifecycleIntentLock) {
      if (preferredGatewayReconnectSuppressed || gatewayConnectionDisplay.value.isConnected || connectingEndpoint != null || proxyReconnectPaused()) return@synchronized
      if (connectedEndpoint != null) {
        val connection = activeGatewayConnection
        val attempt = acceptedConnectAttempt.value
        if (connection != null && attempt != null && connection.attempt === attempt) {
          // Foreground recovery refreshes auth/transport without replacing the user's selection.
          refreshAcceptedGatewayConnection()
        } else {
          refreshGatewayConnection()
        }
      } else {
        val preferred = prefs.gatewayRegistry.activeEntry() ?: return@synchronized
        if (gatewayConnectionOperation?.invoke() == true) {
          pendingForegroundReconnectId = preferred.stableId
          return@synchronized
        }
        val endpoint = resolveRegistryEndpoint(preferred)
        if (endpoint != null) {
          connect(endpoint)
        } else if (waitForDiscovery && _isForeground.value &&
          gatewayConnectionOperation == null && gatewayLifecycleIntentSeq.get() != 0L &&
          preferred.kind == GatewayRegistryEntryKind.DISCOVERED
        ) {
          // A resumed scan clears cached addresses before the first fresh advertisement arrives.
          // Cold startup (intent 0) already has its own discovery-driven connection attempt.
          pendingForegroundReconnectId = preferred.stableId
        }
      }
    }

  private fun rediscoveredGateway(endpoint: GatewayEndpoint): GatewayEndpoint? {
    val display = gatewayConnectionDisplay.value
    if (display.isConnected || display.nodeConnected || operatorSession.isReady() || nodeSession.isReady()) return null
    val discovered = gateways.value.firstOrNull { it.stableId == endpoint.stableId } ?: return null
    if (discovered.host == endpoint.host || discovered.port != endpoint.port) return null
    val entry = prefs.gatewayRegistry.activeEntry() ?: return null
    if (entry.kind != GatewayRegistryEntryKind.DISCOVERED || entry.stableId != endpoint.stableId) return null
    if (prefs.loadGatewayTlsFingerprint(entry.stableId).isNullOrBlank() || prefs.loadGatewayCredentials(entry.stableId).setupTlsFingerprint != null) return null
    if (prefs.gatewayProxyPrincipal(entry.stableId) != null || prefs.hasStagedProxyEdit(entry.stableId) || prefs.loadGatewayCustomHeaders(entry.stableId).isNotEmpty()) return null
    val candidate = endpoint.copy(host = discovered.host)
    if (browserSessions?.isPending(entry.stableId) == true || browserAuthorization(endpoint) != null || browserAuthorization(candidate) != null) return null
    return candidate
  }

  private fun GatewayTlsProbeResult.matchesPin(expected: String?): Boolean {
    val pin = expected?.let(::normalizeGatewayTlsFingerprintInput) ?: return false
    return fingerprintSha256?.let(::normalizeGatewayTlsFingerprintInput) == pin
  }

  private fun rediscoveredRetry(): Pair<GatewayConnectionContext, GatewayEndpoint>? {
    if (!_isForeground.value || preferredGatewayReconnectSuppressed || gatewayConnectionOperation != null ||
      connectingEndpoint != null || _pendingGatewayTrust.value != null
    ) {
      return null
    }
    val connection = activeGatewayConnection ?: return null
    if (connection.attempt == null || connection.attempt !== acceptedConnectAttempt.value || connection.bootstrapHandoff?.completed == false) return null
    val candidate = rediscoveredGateway(connectedEndpoint ?: return null) ?: return null
    synchronized(gatewayStatusLock) {
      if (operatorConnected || _nodeConnected.value || operatorConnectionProblem?.pauseReconnect == true || nodeConnectionProblem?.pauseReconnect == true) return null
    }
    return (connection to candidate).takeIf { connectionManager.resolveTlsParams(candidate) == connection.tls }
  }

  private fun resumePendingForegroundReconnect() {
    synchronized(gatewayLifecycleIntentLock) {
      val pendingId = pendingForegroundReconnectId ?: return
      val preferred = prefs.gatewayRegistry.activeEntry()
      if (!_isForeground.value || preferredGatewayReconnectSuppressed || preferred == null || preferred.stableId != pendingId ||
        gatewayConnectionDisplay.value.isConnected || connectingEndpoint != null || connectedEndpoint != null
      ) {
        pendingForegroundReconnectId = null
        return
      }
      if (gatewayConnectionOperation != null) return
      val endpoint = resolveRegistryEndpoint(preferred) ?: return
      pendingForegroundReconnectId = null
      connect(endpoint)
    }
  }

  /**
   * Reconnect a live node only when Android authority changed since its last connect.
   */
  fun refreshNodePermissionSurface() {
    refreshVoiceWakePermission()
    val permissions = connectionManager.buildPermissions()
    if (permissions == lastNodeConnectOptions?.permissions) return
    refreshAcceptedGatewayConnection(refreshOperator = false)
  }

  fun setCameraEnabled(value: Boolean) {
    if (prefs.cameraEnabled.value == value) return
    prefs.setCameraEnabled(value)
    refreshAcceptedGatewayConnection(refreshOperator = false)
  }

  fun setLocationMode(mode: LocationMode) {
    if (prefs.locationMode.value == mode) return
    prefs.setLocationMode(mode)
    refreshAcceptedGatewayConnection(refreshOperator = false)
  }

  fun grantInstalledAppsDisclosureConsent() {
    if (prefs.installedAppsSharingEnabled.value) return
    prefs.grantInstalledAppsDisclosureConsent()
    refreshAcceptedGatewayConnection(refreshOperator = false)
  }

  fun revokeInstalledAppsDisclosureConsent() {
    if (!prefs.installedAppsSharingEnabled.value) return
    prefs.revokeInstalledAppsDisclosureConsent()
    refreshAcceptedGatewayConnection(refreshOperator = false)
  }

  fun setNotificationForwardingEnabled(value: Boolean) {
    if (prefs.notificationForwardingEnabled.value == value) return
    notificationOutbox.updatePolicy { prefs.setNotificationForwardingEnabled(value) }
  }

  fun setNotificationForwardingMode(mode: NotificationPackageFilterMode) {
    if (prefs.notificationForwardingMode.value == mode) return
    notificationOutbox.updatePolicy { prefs.setNotificationForwardingMode(mode) }
  }

  fun setNotificationForwardingPackages(packages: List<String>) {
    val normalized = packages.map(String::trim).filter(String::isNotEmpty).toSet()
    if (prefs.notificationForwardingPackages.value == normalized) return
    notificationOutbox.updatePolicy { prefs.setNotificationForwardingPackages(normalized.toList()) }
  }

  fun notificationForwardingSessionKey(): String? = prefs.notificationForwardingSessionKey()

  fun setNotificationForwardingSessionKey(value: String?) {
    val normalized = value?.trim()?.takeIf(String::isNotEmpty)
    if (prefs.notificationForwardingSessionKey() == normalized) return
    notificationOutbox.updatePolicy { prefs.setNotificationForwardingSessionKey(normalized) }
  }

  fun setNotificationForwardingQuietHours(
    enabled: Boolean,
    start: String,
    end: String,
  ): Boolean {
    if (!enabled) {
      if (!prefs.notificationForwardingQuietHoursEnabled.value) return true
      return notificationOutbox.updatePolicy {
        prefs.setNotificationForwardingQuietHours(enabled = false, start = start, end = end)
      }
    }
    val normalizedStart = normalizeLocalHourMinute(start) ?: return false
    val normalizedEnd = normalizeLocalHourMinute(end) ?: return false
    val unchanged =
      prefs.notificationForwardingQuietHoursEnabled.value &&
        prefs.notificationForwardingQuietStart.value == normalizedStart &&
        prefs.notificationForwardingQuietEnd.value == normalizedEnd
    if (unchanged) return true
    return notificationOutbox.updatePolicy {
      prefs.setNotificationForwardingQuietHours(
        enabled = true,
        start = normalizedStart,
        end = normalizedEnd,
      )
    }
  }

  fun setVoiceScreenActive(active: Boolean) {
    if (mode == NodeRuntimeMode.ScreenshotFixture) return
    if (!active) {
      stopManualVoiceSession()
    } else {
      refreshTalkSetupReadiness()
    }
    // Don't re-enable on active=true; mic toggle drives that
  }

  fun setMicEnabled(value: Boolean): Unit = setVoiceCaptureMode(if (value) VoiceCaptureMode.ManualMic else VoiceCaptureMode.Off)

  internal fun hasActiveGatewaySwitchAudio(): Boolean =
    synchronized(voiceCaptureOwnershipLock) {
      localMicOwner != null || !isVoiceCaptureModeActive(VoiceCaptureMode.Off)
    }

  internal fun isLocalMicrophoneInUse(): Boolean = synchronized(voiceCaptureOwnershipLock) { localMicOwner != null }

  internal suspend fun checkTalkSetup(): GatewayTalkSetupReadiness = refreshTalkSetupReadinessFromGateway()

  internal fun tryAcquireVoiceNoteMic(): Boolean = setLocalMicActive(LocalMicOwner.VoiceNote, true)

  internal fun releaseVoiceNoteMic() {
    setLocalMicActive(LocalMicOwner.VoiceNote, false)
  }

  internal fun tryAcquireDictationMic(): Boolean = setLocalMicActive(LocalMicOwner.Dictation, true)

  internal fun releaseDictationMic() {
    setLocalMicActive(LocalMicOwner.Dictation, false)
  }

  fun cancelMicCapture() {
    micCapture.cancelMicCapture()
    setVoiceCaptureMode(VoiceCaptureMode.Off, persistManualMic = false)
    prefs.setVoiceMicEnabled(false)
  }

  internal fun acknowledgeTalkModeFailure(notice: TalkFailureNotice): Unit = talkMode.acknowledgeFailure(notice)

  fun setTalkModeEnabled(value: Boolean): Unit = setVoiceCaptureMode(if (value) VoiceCaptureMode.TalkMode else VoiceCaptureMode.Off, userEndedTalk = !value)

  /** The side chat while its sheet is open, otherwise the open chat. */
  internal val frontChat: ChatController get() = sideChats.current.value?.controller ?: chat

  internal fun selectedTalkTarget(): SelectedTalkTarget = frontChat.selectedTalkTarget()

  internal fun startTalkAfterPermission(target: SelectedTalkTarget): Unit = setVoiceCaptureMode(VoiceCaptureMode.TalkMode, expectedTalkTarget = target)

  private var liveCameraSession: ai.openclaw.app.voice.LiveCameraSession? = null

  internal suspend fun shouldStartWebRtcTalk(target: SelectedTalkTarget): Boolean {
    check(_isForeground.value && selectedTalkTarget() == target) { "Select the conversation before starting Talk." }
    val lease = checkNotNull(operatorSession.captureRequestLease(target.gatewayId)) { "Connect the Gateway before starting Talk." }
    if (!lease.supportsMethod("talk.config")) return false
    val readiness = _talkSetupReadiness.value.takeIf { it.webRtcCallConfigured != null } ?: refreshTalkSetupReadinessFromGateway()
    currentCoroutineContext().ensureActive()
    check(lease.isCurrent() && _isForeground.value && selectedTalkTarget() == target) { "Talk conversation changed." }
    if (readiness.webRtcCallConfigured != true || !lease.supportsMethod("talk.client.create")) return false
    return try {
      lease.requireRealtimeOfferTransport()
      true
    } catch (_: GatewayRealtimeOfferTransportUnavailable) {
      false
    }
  }

  internal fun requireLiveCameraTransport(target: SelectedTalkTarget): GatewaySession.RequestLease {
    check(_isForeground.value && selectedTalkTarget() == target) { "Select a conversation before starting live camera." }
    val lease = checkNotNull(operatorSession.captureRequestLease(target.gatewayId)) { "Connect the Gateway before starting live camera." }
    check(lease.supportsMethod("talk.client.create")) { "Update the Gateway to use live camera." }
    lease.requireRealtimeOfferTransport()
    return lease
  }

  internal fun prepareLiveCameraSession(
    target: SelectedTalkTarget,
    onCleanupFailure: () -> Unit,
  ): ai.openclaw.app.voice.LiveCameraSession {
    val lease = requireLiveCameraTransport(target)
    check(setCameraAudioCaptureActive(true)) { "Microphone is busy. Stop other recording and try again." }
    lateinit var owner: ai.openclaw.app.voice.LiveCameraSession
    owner =
      ai.openclaw.app.voice.LiveCameraSession(
        lease = lease,
        target = target,
        isSelected = { _isForeground.value && selectedTalkTarget() == target },
        releaseMicrophone = {
          if (liveCameraSession === owner) {
            liveCameraSession = null
            setCameraAudioCaptureActive(false)
          }
        },
        onCleanupFailure = onCleanupFailure,
      )
    liveCameraSession = owner
    return owner
  }

  fun setTalkMicrophoneMuted(value: Boolean): Unit = talkMode.setMicrophoneMuted(value)

  private suspend fun handleTalkPttStart(): InvokeResult =
    runTalkPttCommand {
      talkMode.finishingPushToTalkCaptureId?.let {
        return@runTalkPttCommand InvokeResult.error(
          code = "PTT_BUSY",
          message = "PTT_BUSY: previous push-to-talk turn is still finishing",
        )
      }
      val lifecycleEpoch = voiceLifecycleEpoch.get()
      val commandEpoch = talkPttCommandEpoch.get()
      if (!_isForeground.value) {
        val payload = talkMode.beginPushToTalk(allowNewCapture = false)
        return@runTalkPttCommand InvokeResult.ok(payload.toJson())
      }
      val payload =
        withPreparedTalkPttCommand(lifecycleEpoch, commandEpoch) { ownershipEpoch ->
          val started =
            talkMode.beginPushToTalk(
              allowNewCapture = true,
              canStartCapture = {
                isTalkPttCommandCurrent(lifecycleEpoch, commandEpoch, ownershipEpoch)
              },
            )
          recordTalkPttOwnership(captureId = started.captureId, ownershipEpoch = ownershipEpoch)
          started
        }
      InvokeResult.ok(payload.toJson())
    }

  private suspend fun handleTalkPttOnce(): InvokeResult =
    runTalkPttCommand {
      currentTalkPttOnceBusy()?.let { busy ->
        return@runTalkPttCommand InvokeResult.ok(busy.payload.toJson())
      }
      val lifecycleEpoch = voiceLifecycleEpoch.get()
      val commandEpoch = talkPttCommandEpoch.get()
      val start =
        withPreparedTalkPttCommand(
          lifecycleEpoch = lifecycleEpoch,
          commandEpoch = commandEpoch,
          beforePrepare = ::currentTalkPttOnceBusy,
        ) { ownershipEpoch ->
          val started =
            talkMode.beginPushToTalkOnce(
              canStartCapture = {
                isTalkPttCommandCurrent(lifecycleEpoch, commandEpoch, ownershipEpoch)
              },
            )
          when (started) {
            is TalkPttOnceStart.Busy -> {
              cleanupFailedTalkCapture(ownershipEpoch)
            }

            is TalkPttOnceStart.Started -> {
              recordTalkPttOwnership(captureId = started.captureId, ownershipEpoch = ownershipEpoch)
            }
          }
          started
        }
      val payload =
        try {
          talkMode.awaitPushToTalkOnce(start)
        } finally {
          if (start is TalkPttOnceStart.Started) {
            finishTalkCaptureIfIdleAfterPreparation(start.captureId)
          }
        }
      InvokeResult.ok(payload.toJson())
    }

  private fun currentTalkPttOnceBusy(): TalkPttOnceStart.Busy? {
    val captureId = talkMode.activePushToTalkCaptureId ?: talkMode.finishingPushToTalkCaptureId ?: return null
    return TalkPttOnceStart.Busy(
      TalkPttStopPayload(captureId = captureId, transcript = null, status = "busy"),
    )
  }

  private fun isTalkPttCommandCurrent(
    lifecycleEpoch: Long,
    commandEpoch: Long,
    ownershipEpoch: Long? = null,
  ): Boolean =
    _isForeground.value &&
      voiceLifecycleEpoch.get() == lifecycleEpoch &&
      talkPttCommandEpoch.get() == commandEpoch &&
      (ownershipEpoch == null || voiceCaptureOwnershipEpoch.get() == ownershipEpoch)

  private suspend fun <T> withPreparedTalkPttCommand(
    lifecycleEpoch: Long,
    commandEpoch: Long,
    beforePrepare: () -> T? = { null },
    block: suspend (ownershipEpoch: Long) -> T,
  ): T =
    voiceCapturePreparationMutex.withLock {
      // Preparation suspends while gateway config loads. Serialize ownership so
      // a stale command cannot clean up a newer command before capture starts.
      check(isTalkPttCommandCurrent(lifecycleEpoch, commandEpoch)) {
        "NODE_BACKGROUND_UNAVAILABLE: command requires foreground"
      }
      beforePrepare()?.let { return@withLock it }
      val ownershipEpoch = prepareTalkCapture(lifecycleEpoch, commandEpoch)
      try {
        check(isTalkPttCommandCurrent(lifecycleEpoch, commandEpoch, ownershipEpoch)) {
          "NODE_BACKGROUND_UNAVAILABLE: command requires foreground"
        }
        block(ownershipEpoch)
      } catch (err: Throwable) {
        cleanupFailedTalkCapture(ownershipEpoch)
        throw err
      }
    }

  private suspend fun runTalkPttCommand(block: suspend () -> InvokeResult): InvokeResult =
    try {
      block()
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      val (code, message) = invokeErrorFromThrowable(err)
      InvokeResult.error(code = code, message = message)
    }

  private suspend fun prepareTalkCapture(
    lifecycleEpoch: Long,
    commandEpoch: Long,
  ): Long {
    // Publish preparation on Main with lifecycle shutdown. After this block
    // yields, preparation must not write capture state that backgrounding cleared.
    val (ownershipEpoch, suppressionUpdate) =
      withContext(Dispatchers.Main) {
        synchronized(voiceCaptureOwnershipLock) {
          check(isTalkPttCommandCurrent(lifecycleEpoch, commandEpoch)) {
            "NODE_BACKGROUND_UNAVAILABLE: command requires foreground"
          }
          localMicOwner?.let { throw IllegalStateException(it.busyMessage) }
          if (!hasRecordAudioPermission()) {
            throw IllegalStateException("MIC_PERMISSION_REQUIRED: grant Microphone permission")
          }
          val epoch = voiceCaptureOwnershipEpoch.incrementAndGet()
          val update = setExternalAudioCaptureActiveLocked(true)
          micCapture.setMicEnabled(false)
          stopVoicePlayback()
          NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.TalkMode)
          talkMode.ttsOnAllResponses = true
          talkMode.setPlaybackEnabled(speakerEnabled.value)
          epoch to update
        }
      }
    applyVoiceWakeSuppression(suppressionUpdate)
    try {
      micCapture.awaitCaptureStopped()
      talkMode.audioRetirement.await()
      talkMode.refreshConfig()
      return ownershipEpoch
    } catch (err: Throwable) {
      cleanupFailedTalkCapture(ownershipEpoch)
      throw err
    }
  }

  private fun cleanupFailedTalkCapture(ownershipEpoch: Long) {
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        // TalkModeManager owns capture-scoped cancellation. A stale invoke must not
        // tear down a newer capture after a background/foreground transition.
        if (voiceCaptureOwnershipEpoch.get() == ownershipEpoch) {
          talkMode.activePushToTalkCaptureId?.let { captureId ->
            // An idempotent retry can fail while the original capture remains live.
            // Transfer preparation ownership so its eventual stop still cleans up.
            talkPttOwnership.set(TalkPttOwnership(captureId = captureId, epoch = ownershipEpoch))
            return
          }
        }
        finishTalkCaptureIfIdleUnderOwnershipLock(ownershipEpoch)
      }
    applyVoiceWakeSuppression(suppressionUpdate)
  }

  private fun recordTalkPttOwnership(
    captureId: String,
    ownershipEpoch: Long,
  ) {
    synchronized(voiceCaptureOwnershipLock) {
      if (voiceCaptureOwnershipEpoch.get() == ownershipEpoch) {
        talkPttOwnership.set(TalkPttOwnership(captureId = captureId, epoch = ownershipEpoch))
      }
    }
  }

  private suspend fun finishTalkCaptureIfIdleAfterPreparation(captureId: String) {
    withContext(NonCancellable) {
      voiceCapturePreparationMutex.withLock {
        finishTalkCaptureIfIdleLocked(captureId)
      }
    }
  }

  private suspend fun handleTalkPttStop(stopCapture: suspend () -> TalkPttStopPayload): InvokeResult =
    runTalkPttCommand {
      // Preparation can suspend on gateway config. Invalidate it before waiting,
      // while later starts queue behind this stop with the new command epoch.
      talkPttCommandEpoch.incrementAndGet()
      val payload =
        withContext(NonCancellable) {
          voiceCapturePreparationMutex.withLock {
            stopCapture().also { finishTalkCaptureIfIdleLocked(it.captureId) }
          }
        }
      InvokeResult.ok(payload.toJson())
    }

  private fun finishTalkCaptureIfIdleLocked(captureId: String) {
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        val ownership = talkPttOwnership.get()
        if (ownership?.captureId != captureId || !talkPttOwnership.compareAndSet(ownership, null)) return
        finishTalkCaptureIfIdleUnderOwnershipLock(ownership.epoch)
      }
    applyVoiceWakeSuppression(suppressionUpdate)
  }

  private fun finishTalkCaptureIfIdleUnderOwnershipLock(ownershipEpoch: Long): VoiceWakeSuppressionUpdate? {
    if (ownershipEpoch == 0L || voiceCaptureOwnershipEpoch.get() != ownershipEpoch) return null
    if (!talkMode.isEnabled.value && !talkMode.isListening.value && !talkMode.isSpeaking.value) {
      talkMode.ttsOnAllResponses = false
      NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
      return setExternalAudioCaptureActiveLocked(false)
    }
    return null
  }

  private fun finishTalkModeAfterRelayClose(
    ownershipEpoch: Long,
    isCurrent: () -> Boolean,
  ) {
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        if (_voiceCaptureMode.value != VoiceCaptureMode.TalkMode || voiceCaptureOwnershipEpoch.get() != ownershipEpoch || !isCurrent()) return
        talkPttCommandEpoch.incrementAndGet()
        voiceCaptureOwnershipEpoch.incrementAndGet()
        _voiceCaptureMode.value = VoiceCaptureMode.Off
        talkMode.ttsOnAllResponses = false
        NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
        setExternalAudioCaptureActiveLocked(false)
      }
    applyVoiceWakeSuppression(suppressionUpdate)
  }

  val speakerEnabled: StateFlow<Boolean>
    get() = prefs.speakerEnabled

  fun setSpeakerEnabled(value: Boolean) {
    prefs.setSpeakerEnabled(value)
    if (voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.setPlaybackEnabled(value)
    }
    // Keep TalkMode in sync so any active Talk playback also respects speaker mute.
    talkMode.setPlaybackEnabled(value)
  }

  fun setPreferredAudioInputDevice(value: String?): Unit = prefs.setPreferredAudioInputDevice(value)

  fun setVoiceWakeEnabled(value: Boolean) {
    if (value && !voiceWakeManager.isAvailable) return
    if (prefs.voiceWakeEnabled.value == value) return
    prefs.setVoiceWakeEnabled(value)
    voiceWakeManager.setEnabled(value)
    refreshVoiceWakeCapabilitySurfaceIfChanged()
  }

  fun setVoiceWakeWords(words: List<String>) {
    val sanitized = VoiceWakePreferences.sanitizeTriggerWords(words)
    if (mode == NodeRuntimeMode.ScreenshotFixture) {
      prefs.setVoiceWakeWords(sanitized)
      voiceWakeManager.updateTriggerWords(sanitized)
      voiceWakeWordsSaveState.value = VoiceWakeWordsSave.Saved
      return
    }
    val gatewayScope = captureGatewayDataScope()
    if (gatewayScope == null || !isVoiceWakeWordsReadyFor(gatewayScope.stableId)) {
      voiceWakeWordsSaveState.value = VoiceWakeWordsSave.Failed
      return
    }
    val saveSeq = voiceWakeWordsSaveSeq.incrementAndGet()
    val requestRevision = currentVoiceWakeWordsRevision()
    voiceWakeWordsSaveState.value = VoiceWakeWordsSave.Saving
    scope.launch {
      var published = false
      try {
        val response =
          requestGatewayData(
            gatewayScope,
            GatewayMethod.VoicewakeSet.rawValue,
            buildJsonObject {
              put("triggers", JsonArray(sanitized.map(::JsonPrimitive)))
            }.toString(),
          )
        val canonical = parseVoiceWakeWords(response) ?: error("voicewake.set returned invalid triggers")
        published =
          publishGatewayData(gatewayScope) {
            if (saveSeq == voiceWakeWordsSaveSeq.get()) {
              applyAuthoritativeVoiceWakeWords(
                words = canonical,
                gatewayStableId = gatewayScope.stableId,
                expectedRevision = requestRevision,
              )
              voiceWakeWordsSaveState.value = VoiceWakeWordsSave.Saved
            }
          }
      } catch (_: CancellationException) {
        // Gateway-scope retirement owns state reset; never publish the old response.
      } catch (err: Throwable) {
        Log.d("OpenClawRuntime", "voicewake.set failed: ${err.message ?: err::class.java.simpleName}")
        if (saveSeq == voiceWakeWordsSaveSeq.get() && isGatewayDataScopeCurrent(gatewayScope)) {
          voiceWakeWordsSaveState.value = VoiceWakeWordsSave.Failed
        }
      } finally {
        if (!published && saveSeq == voiceWakeWordsSaveSeq.get() && !isGatewayDataScopeCurrent(gatewayScope)) {
          voiceWakeWordsSaveState.value = null
        }
      }
    }
  }

  internal fun acknowledgeVoiceWakeWordsSave() {
    voiceWakeWordsSaveState.compareAndSet(VoiceWakeWordsSave.Saved, null)
  }

  internal fun setVoiceWakeBackgroundListeningAllowed(allowed: Boolean) {
    voiceWakeManager.setBackgroundListeningAllowed(allowed)
  }

  fun refreshVoiceWakePermission() {
    voiceWakeManager.refreshPermission()
    refreshVoiceWakeCapabilitySurfaceIfChanged()
  }

  private fun isVoiceWakeCapabilityEnabled(): Boolean =
    prefs.voiceWakeEnabled.value &&
      voiceWakeManager.isAvailable &&
      hasRecordAudioPermission() &&
      isVoiceWakeWordsReadyForCurrentGateway()

  private fun refreshVoiceWakeCapabilitySurfaceIfChanged() {
    val enabled = isVoiceWakeCapabilityEnabled()
    if (enabled == lastVoiceWakeCapabilityEnabled) return
    lastVoiceWakeCapabilityEnabled = enabled
    refreshAcceptedGatewayConnection(refreshOperator = false)
  }

  suspend fun runVoiceE2e(
    mode: String,
    transcript: String,
    realtimeAssistantText: String,
    timeoutMs: Long,
  ): VoiceE2eResult {
    check(BuildConfig.DEBUG) { "voice e2e is debug-only" }
    check(gatewayConnectionDisplay.value.isConnected) { "gateway not connected" }
    check(hasRecordAudioPermission()) { "microphone permission missing" }

    val normalizedMode = mode.trim().lowercase().ifEmpty { "both" }
    val runNormal = normalizedMode == "both" || normalizedMode == "normal" || normalizedMode == "dictation"
    val runRealtime = normalizedMode == "both" || normalizedMode == "realtime" || normalizedMode == "talk"
    require(runNormal || runRealtime) { "unknown voice e2e mode: $mode" }

    val previousSpeakerEnabled = speakerEnabled.value
    setSpeakerEnabled(false)
    var completed = false
    return try {
      VoiceE2eResult(
        normal =
          if (runNormal) {
            runNormalVoiceE2e(transcript = transcript, timeoutMs = timeoutMs)
          } else {
            null
          },
        realtime =
          if (runRealtime) {
            runRealtimeVoiceE2e(
              transcript = transcript,
              assistantText = realtimeAssistantText,
              timeoutMs = timeoutMs,
            )
          } else {
            null
          },
      ).also { completed = true }
    } finally {
      if (!completed) {
        stopActiveVoiceSession()
      }
      setSpeakerEnabled(previousSpeakerEnabled)
    }
  }

  private suspend fun runNormalVoiceE2e(
    transcript: String,
    timeoutMs: Long,
  ): VoiceE2eSliceResult {
    stopActiveVoiceSession()
    setVoiceCaptureMode(VoiceCaptureMode.ManualMic)
    micCapture.submitTranscribedMessage(transcript)
    awaitVoiceConversation(timeoutMs = timeoutMs) {
      micCapture.conversation.value.any { it.role == VoiceConversationRole.Assistant && !it.isStreaming }
    }
    val entries = micCapture.conversation.value
    return VoiceE2eSliceResult(
      mode = "normal",
      status = micCapture.statusText.value,
      userText = entries.lastOrNull { it.role == VoiceConversationRole.User }?.text,
      assistantText = entries.lastOrNull { it.role == VoiceConversationRole.Assistant }?.text,
    )
  }

  private suspend fun runRealtimeVoiceE2e(
    transcript: String,
    assistantText: String,
    timeoutMs: Long,
  ): VoiceE2eSliceResult {
    stopActiveVoiceSession()
    setVoiceCaptureMode(VoiceCaptureMode.TalkMode)
    talkMode.runE2eRealtimeTurn(
      userText = transcript,
      assistantText = assistantText,
      timeoutMs = timeoutMs,
    )
    awaitVoiceConversation(timeoutMs = timeoutMs) {
      val entries = talkMode.conversation.value
      entries.any { it.role == VoiceConversationRole.User && !it.isStreaming } &&
        entries.any { it.role == VoiceConversationRole.Assistant && !it.isStreaming }
    }
    val entries = talkMode.conversation.value
    return VoiceE2eSliceResult(
      mode = "realtime",
      status = talkMode.statusText.value,
      userText = entries.lastOrNull { it.role == VoiceConversationRole.User }?.text,
      assistantText = entries.lastOrNull { it.role == VoiceConversationRole.Assistant }?.text,
    )
  }

  private suspend fun awaitVoiceConversation(
    timeoutMs: Long,
    ready: () -> Boolean,
  ) {
    withTimeout(timeoutMs) {
      while (!ready()) {
        delay(100L)
      }
    }
  }

  private fun setVoiceCaptureMode(
    mode: VoiceCaptureMode,
    persistManualMic: Boolean = true,
    userEndedTalk: Boolean = false,
    expectedTalkTarget: SelectedTalkTarget? = null,
  ) {
    // Microphone handoff can suspend while the user switches chats.
    val target = if (mode == VoiceCaptureMode.TalkMode) selectedTalkTarget() else null
    if (expectedTalkTarget != null && expectedTalkTarget != target) return
    val talkSessionKey = target?.callKey
    if (talkSessionKey.equals("unknown", true) || talkSessionKey.equals("global", true)) {
      talkMode.reportUnsupportedConversation()
      return
    }
    var startAfterSuppression: VoiceCaptureMode? = null
    var ownershipEpoch = 0L
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        if (mode != VoiceCaptureMode.Off && (gatewayConnectionHandoff.value.pending || localMicOwner != null)) return
        // Every mode command cancels queued PTT intent; only a real transition replaces the capture owner.
        talkPttCommandEpoch.incrementAndGet()
        val permissionDenied = mode.requiresMicrophonePermission && !hasRecordAudioPermission()
        val captureMode = if (permissionDenied) VoiceCaptureMode.Off else mode
        if (permissionDenied) prefs.setVoiceMicEnabled(false)
        if (_voiceCaptureMode.value == captureMode && isVoiceCaptureModeActive(captureMode)) return
        ownershipEpoch = voiceCaptureOwnershipEpoch.incrementAndGet()
        talkPttOwnership.set(null)
        _voiceCaptureMode.value = captureMode
        _activeAudioInputDevicePreference.value = null
        when (captureMode) {
          VoiceCaptureMode.Off -> {
            talkMode.ttsOnAllResponses = false
            talkMode.stopAllCapture(userEndedTalk = userEndedTalk)
            stopVoicePlayback()
            micCapture.setMicEnabled(false)
            if (persistManualMic) {
              prefs.setVoiceMicEnabled(false)
            }
            NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
            setExternalAudioCaptureActiveLocked(false)
          }

          VoiceCaptureMode.ManualMic -> {
            talkMode.ttsOnAllResponses = false
            talkMode.stopAllCapture()
            NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.ManualMic)
            if (persistManualMic) {
              prefs.setVoiceMicEnabled(true)
            }
            // Tapping mic on interrupts any active TTS (barge-in).
            stopVoicePlayback()
            scope.launch { talkMode.refreshConfig() }
            startAfterSuppression = VoiceCaptureMode.ManualMic
            setExternalAudioCaptureActiveLocked(true)
          }

          VoiceCaptureMode.TalkMode -> {
            if (persistManualMic) {
              prefs.setVoiceMicEnabled(false)
            }
            micCapture.setMicEnabled(false)
            NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.TalkMode)
            talkMode.ttsOnAllResponses = true
            talkMode.setPlaybackEnabled(speakerEnabled.value)
            scope.launch { talkMode.refreshConfig() }
            talkMode.stopAllCapture()
            startAfterSuppression = VoiceCaptureMode.TalkMode
            setExternalAudioCaptureActiveLocked(true)
          }
        }
      }
    applyVoiceWakeSuppression(suppressionUpdate)
    if (startAfterSuppression == null) return
    scope.launch(start = CoroutineStart.UNDISPATCHED) {
      try {
        if (startAfterSuppression == VoiceCaptureMode.TalkMode) micCapture.awaitCaptureStopped()
        talkMode.audioRetirement.await()
      } catch (error: CancellationException) {
        throw error
      } catch (error: Exception) {
        val failed =
          synchronized(voiceCaptureOwnershipLock) {
            if (voiceCaptureOwnershipEpoch.get() != ownershipEpoch) return@launch
            voiceCaptureOwnershipEpoch.incrementAndGet()
            _voiceCaptureMode.value = VoiceCaptureMode.Off
            talkMode.ttsOnAllResponses = false
            talkMode.stopAllCapture(nativeText("Start failed: \$message", error.message.orEmpty()))
            prefs.setVoiceMicEnabled(false)
            NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
            setExternalAudioCaptureActiveLocked(false)
          }
        applyVoiceWakeSuppression(failed)
        return@launch
      }
      synchronized(voiceCaptureOwnershipLock) {
        if (voiceCaptureOwnershipEpoch.get() != ownershipEpoch || _voiceCaptureMode.value != startAfterSuppression) return@launch
        when (startAfterSuppression) {
          VoiceCaptureMode.ManualMic -> micCapture.setMicEnabled(true)
          VoiceCaptureMode.TalkMode -> talkMode.setEnabled(true, sessionKey = talkSessionKey, selectedKey = target?.selectedKey)
          else -> Unit
        }
      }
    }
  }

  private fun stopManualVoiceSession() {
    if (_voiceCaptureMode.value != VoiceCaptureMode.ManualMic) return
    setVoiceCaptureMode(VoiceCaptureMode.Off)
  }

  private fun stopActiveVoiceSession() {
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        talkPttCommandEpoch.incrementAndGet()
        voiceCaptureOwnershipEpoch.incrementAndGet()
        talkPttOwnership.set(null)
        talkMode.ttsOnAllResponses = false
        talkMode.stopAllCapture()
        stopVoicePlayback()
        micCapture.setMicEnabled(false)
        prefs.setVoiceMicEnabled(false)
        NodeForegroundService.setVoiceCaptureMode(appContext, VoiceCaptureMode.Off)
        _voiceCaptureMode.value = VoiceCaptureMode.Off
        setExternalAudioCaptureActiveLocked(false)
      }
    applyVoiceWakeSuppression(suppressionUpdate)
  }

  private fun setExternalAudioCaptureActiveLocked(active: Boolean): VoiceWakeSuppressionUpdate {
    externalAudioCaptureActive.value = active
    return createVoiceCaptureSuppressionUpdateLocked()
  }

  internal fun setCameraAudioCaptureActive(active: Boolean): Boolean = setLocalMicActive(LocalMicOwner.Camera, active)

  private fun setLocalMicActive(
    owner: LocalMicOwner,
    active: Boolean,
  ): Boolean {
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        if (active) {
          if (
            (owner != LocalMicOwner.Camera && gatewayConnectionHandoff.value.pending) ||
            localMicOwner != null ||
            !isVoiceCaptureModeActive(VoiceCaptureMode.Off)
          ) {
            return false
          }
          localMicOwner = owner
        } else if (localMicOwner == owner) {
          localMicOwner = null
        }
        createVoiceWakeSuppressionUpdateLocked(owner.suppressionReason, active)
      }
    applyVoiceWakeSuppression(suppressionUpdate)
    return true
  }

  private fun acquireVoiceReplySpeechSuppression() {
    if (voiceReplySpeechDepth.incrementAndGet() == 1) {
      voiceWakeManager.setSuppressed(VoiceWakeSuppressionReason.VoiceReplySpeech, true)
    }
  }

  private fun releaseVoiceReplySpeechSuppression() {
    while (true) {
      val depth = voiceReplySpeechDepth.get()
      if (depth == 0) return
      if (!voiceReplySpeechDepth.compareAndSet(depth, depth - 1)) continue
      if (depth == 1) {
        voiceWakeManager.setSuppressed(VoiceWakeSuppressionReason.VoiceReplySpeech, false)
      }
      return
    }
  }

  private fun reconcileVoiceWakeCaptureSuppression() {
    val suppressionUpdate =
      synchronized(voiceCaptureOwnershipLock) {
        createVoiceCaptureSuppressionUpdateLocked()
      }
    applyVoiceWakeSuppression(suppressionUpdate)
  }

  private fun createVoiceCaptureSuppressionUpdateLocked(): VoiceWakeSuppressionUpdate =
    createVoiceWakeSuppressionUpdateLocked(
      reason = VoiceWakeSuppressionReason.VoiceCapture,
      suppressed = externalAudioCaptureActive.value || micCapture.micCooldown.value || talkMode.audioRetirement.pending || micCapture.audioRetirement.pending,
    )

  private fun createVoiceWakeSuppressionUpdateLocked(
    reason: VoiceWakeSuppressionReason,
    suppressed: Boolean,
  ): VoiceWakeSuppressionUpdate {
    voiceWakeSuppressionRevision += 1
    return VoiceWakeSuppressionUpdate(
      reason = reason,
      suppressed = suppressed,
      revision = voiceWakeSuppressionRevision,
    )
  }

  private fun applyVoiceWakeSuppression(update: VoiceWakeSuppressionUpdate?) {
    if (update == null) return
    // Versioned application happens after ownership unlock. This avoids a main
    // looper lock inversion while preventing an older release from winning.
    voiceWakeManager.setSuppressed(
      reason = update.reason,
      suppressed = update.suppressed,
      revision = update.revision,
    )
  }

  private fun stopVoicePlayback() {
    talkMode.stopTts()
    if (voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.stopTts()
    }
  }

  private val VoiceCaptureMode.requiresMicrophonePermission: Boolean
    get() = this == VoiceCaptureMode.ManualMic || this == VoiceCaptureMode.TalkMode

  private fun isVoiceCaptureModeActive(mode: VoiceCaptureMode): Boolean =
    when (mode) {
      VoiceCaptureMode.Off -> {
        localMicOwner != LocalMicOwner.Camera &&
          !externalAudioCaptureActive.value &&
          !micCapture.micEnabled.value &&
          !micCapture.micCooldown.value &&
          !micCapture.audioRetirement.pending &&
          !talkMode.audioRetirement.pending &&
          !talkMode.isEnabled.value &&
          talkMode.activePushToTalkCaptureId == null
      }

      VoiceCaptureMode.ManualMic, VoiceCaptureMode.TalkMode -> {
        externalAudioCaptureActive.value &&
          micCapture.micEnabled.value == (mode == VoiceCaptureMode.ManualMic) &&
          talkMode.isEnabled.value == (mode == VoiceCaptureMode.TalkMode) &&
          talkMode.activePushToTalkCaptureId == null
      }
    }

  internal fun browserCancellation(endpoint: GatewayEndpoint): (String, Boolean) -> Unit {
    val wasConnected = synchronized(gatewayStatusLock) { operatorConnected && connectedEndpoint?.stableId == endpoint.stableId }
    return { profileName, restored ->
      operatorSession.retireBrowserCredentialEpoch(profileName)
      nodeSession.retireBrowserCredentialEpoch(profileName)
      secondaryOperatorSessions.values.forEach { it.session.retireBrowserCredentialEpoch(profileName) }
      if (restored && wasConnected) {
        synchronized(gatewayLifecycleIntentLock) {
          if (gatewayConnectionOperation == null && !preferredGatewayReconnectSuppressed && connectedEndpoint?.stableId == endpoint.stableId) refreshGatewayConnection()
        }
      }
    }
  }

  internal fun resumeBrowserConnection(
    endpoint: GatewayEndpoint,
    currentAttempt: () -> Boolean,
  ) {
    if (!endpoint.tlsEnabled || connectionManager.resolveTlsParams(endpoint) == null) return
    val intent = beginGatewayReplacementOperation(currentAttempt) ?: return
    launchConnect(endpoint, explicitAuth = null, intent = intent)
  }

  fun refreshGatewayConnection(
    isCurrent: () -> Boolean = { true },
    manualTlsTrust: Boolean = false,
  ) {
    val intent = beginGatewayReplacementOperation(isCurrent) ?: return
    intent.manualTlsTrust = manualTlsTrust
    intent.handedOff = true
    launchGatewayLifecycle(intent) {
      val endpoint = connectedEndpoint
      if (endpoint == null) {
        val preferred = resolvePreferredGatewayEndpoint()
        if (preferred == null) {
          finishGatewayConnectionOperation(intent)
          setStandaloneGatewayStatus("Failed: no saved gateway endpoint")
        } else {
          launchConnect(preferred, explicitAuth = null, intent = intent)
        }
        return@launchGatewayLifecycle
      }
      if (manualTlsTrust || !connectionManager.resolveTlsParams(endpoint)?.expectedFingerprint.isNullOrBlank()) {
        // Revisit saved-pin trust without resetting the unchanged Gateway's chat scope.
        val retry = if (manualTlsTrust) null else rediscoveredGateway(endpoint)
        val connectAttemptId = beginConnectAttempt(endpoint, intent)
        beginGatewayTlsCheck(endpoint, resolveGatewayConnectAuth(endpoint), intent, connectAttemptId, retry)
        return@launchGatewayLifecycle
      }
      finishGatewayConnectionOperation(intent)
      updateStatus {
        operatorStatusText = "Connecting…"
        operatorConnectionProblem = null
      }
      connectWithAuth(endpoint = endpoint, auth = resolveGatewayConnectAuth(endpoint)) {
        beginConnectAttempt(endpoint)
      }
    }
  }

  private fun refreshAcceptedGatewayConnection(
    connection: GatewayConnectionContext? = activeGatewayConnection,
    refreshOperator: Boolean = true,
  ) {
    nodeApproval.invalidate()
    if (connection == null) return
    val endpoint = connectedEndpoint ?: return
    launchGatewayLifecycle({
      val accepted = acceptedConnectAttempt.value
      // A settled replacement may leave a healthy physical connection, but pending replacement trust still owns admission.
      activeGatewayConnection === connection &&
        (if (accepted == null) gatewayConnectionOperation == null else accepted === connection.attempt) &&
        connectedEndpoint?.stableId == endpoint.stableId
    }) {
      if (preferredGatewayReconnectSuppressed || proxyReconnectPaused()) return@launchGatewayLifecycle
      if (connection.bootstrapHandoff?.completed == false) {
        // Onboarding permissions may change after the Gateway consumes its setup token but
        // before hello delivers durable role grants. Keep that handoff alive; reconnect with
        // the latest capability surface as soon as its node hello has been accepted.
        connection.refreshAfterBootstrap = true
        // Publish before checking readiness so a concurrent hello either observes the request
        // in onConnected or leaves this caller responsible for refreshing the ready session.
        if (!nodeSession.isReady()) return@launchGatewayLifecycle
      }
      val auth = resolveGatewayConnectAuth(endpoint)
      if (refreshOperator || connection.refreshAfterBootstrap) {
        connectWithAuth(endpoint = endpoint, auth = auth)
      } else {
        // Phone authority is declared only by the node. Keep the operator transport and
        // its in-flight Chat/Talk requests alive while publishing the new node surface.
        val options = connectionManager.buildNodeConnectOptions()
        // Permission callbacks may queue behind the same lifecycle operation. Compare at
        // admission so a duplicate cannot retire the node handshake we just started.
        if (options == lastNodeConnectOptions) return@launchGatewayLifecycle
        runGatewayConnectOperation {
          connectNodeSession(endpoint, auth, connectionManager.resolveTlsParams(endpoint), options)
        }
      }
    }
  }

  /** NodeApp holds service control before this lifecycle/microphone admission, matching Stop's lock order. */
  internal fun beginQuickGatewayConnectionOperation(
    createIntent: () -> (() -> Boolean),
  ): GatewayConnectionOperation? =
    synchronized(gatewayLifecycleIntentLock) {
      synchronized(voiceCaptureOwnershipLock) {
        if (gatewayConnectionHandoff.value.pending || hasActiveGatewaySwitchAudio()) {
          null
        } else {
          beginGatewayConnectionOperation(createIntent())
        }
      }
    }

  internal fun beginGatewayConnectionOperation(isCurrent: () -> Boolean): GatewayConnectionOperation? =
    synchronized(gatewayLifecycleIntentLock) {
      if (!isCurrent()) return@synchronized null
      // The ViewModel starts this owner before its config queue. Reuse its deadline;
      // a new UI request supersedes queued work, not an already accepted target.
      if (isCurrent is GatewayConnectionOperation) {
        return@synchronized isCurrent.takeIf { gatewayConnectionOperation === it }
      }
      val previousFailure = gatewayConnectionDisplay.value.problem?.isNetworkFailure == true
      createGatewayConnectionOperation(gatewayLifecycleIntent(advanceGatewayRequestIntent(), isCurrent), previousFailure, callerIsCurrent = isCurrent)
    }

  private fun beginGatewayReplacementOperation(isCurrent: () -> Boolean): GatewayConnectionOperation? =
    synchronized(gatewayLifecycleIntentLock) {
      val operation = beginGatewayConnectionOperation(isCurrent) ?: return@synchronized null
      // Endpoint validation (or an explicit connect/refresh) commits replacement intent before
      // queued cleanup. Generic UI operation birth and same/unavailable selections do not.
      clearAcceptedConnectAttempt()
      activeGatewayConnection?.bootstrapHandoff?.invalidate()
      operation
    }

  private fun createGatewayConnectionOperation(
    isCurrent: () -> Boolean,
    waitingForCleanup: Boolean = false,
    callerIsCurrent: () -> Boolean = isCurrent,
  ): GatewayConnectionOperation {
    val operation = GatewayConnectionOperation(isCurrent, callerIsCurrent)
    gatewayConnectionOperation = operation
    publishGatewayAdmission(operation, waitingForCleanup)
    operation.deadline =
      scope.launch(start = CoroutineStart.UNDISPATCHED) {
        delay(GATEWAY_CONNECT_TIMEOUT_MS)
        synchronized(gatewayLifecycleIntentLock) {
          operation.deadlineExpired = true
          if (operation.waitingForAdmission) publishGatewayAdmission(operation, waitingForCleanup = true)
        }
      }
    return operation
  }

  private fun publishGatewayAdmission(
    operation: GatewayConnectionOperation,
    waitingForCleanup: Boolean,
  ) {
    if (gatewayConnectionOperation !== operation ||
      (!operation() && acceptedConnectAttempt.value?.operation !== operation)
    ) {
      return
    }
    val problem =
      if (waitingForCleanup) {
        gatewayConnectionProblem(gatewayNetworkConnectError(waitingForCleanup = true), false, null)
      } else {
        null
      }
    updateStatus(preserveStandalone = true) {
      val statusText = problem?.message ?: nativeText("Connecting…").source
      gatewayRetirementDisplay = GatewayConnectionDisplay(false, statusText, problem)
    }
  }

  internal fun finishGatewayConnectionOperation(
    operation: GatewayConnectionOperation,
    unlessHandedOff: Boolean = false,
  ) = synchronized(gatewayLifecycleIntentLock) {
    if (unlessHandedOff && operation.handedOff) return@synchronized
    operation.deadline?.cancel()
    operation.deadline = null
    val attempt = acceptedConnectAttempt.value
    if (attempt != null && attempt.operation === operation) attempt.operation = null
    if (gatewayConnectionOperation !== operation) return@synchronized
    // A transient same/unavailable selection may have covered accepted TLS progress.
    // Restore that owner's original budget, rather than restarting it or losing its timer.
    gatewayConnectionOperation = attempt?.operation
    if (gatewayRetirementDisplay != null) updateStatus(preserveStandalone = true) { gatewayRetirementDisplay = null }
    gatewayConnectionOperation?.let {
      if (it.waitingForAdmission) {
        publishGatewayAdmission(it, waitingForCleanup = it.deadlineExpired)
      } else {
        setStandaloneGatewayStatus("Verify gateway TLS fingerprint…")
      }
    } ?: resumePendingForegroundReconnect()
  }

  private fun advanceGatewayRequestIntent(): Long {
    pendingForegroundReconnectId = null
    gatewayConnectionOperation
      ?.takeUnless { acceptedConnectAttempt.value?.operation === it }
      ?.let { finishGatewayConnectionOperation(it) }
    return gatewayLifecycleIntentSeq.incrementAndGet().also { requestBackgroundGatewayReconciliation() }
  }

  // Queued callers retire immediately; accepted work retires only with its target.
  private fun advanceGatewayLifecycleIntent(retiringGatewayId: String? = null): Long =
    synchronized(gatewayLifecycleIntentLock) {
      val sequence = advanceGatewayRequestIntent()
      if (retiringGatewayId == null || connectedEndpoint?.stableId == retiringGatewayId || connectingEndpoint?.stableId == retiringGatewayId) {
        clearAcceptedConnectAttempt()
        activeGatewayConnection?.bootstrapHandoff?.invalidate()
      }
      sequence
    }

  private fun gatewayLifecycleIntent(
    sequence: Long = gatewayLifecycleIntentSeq.get(),
    callerIsCurrent: () -> Boolean = { true },
  ): () -> Boolean = { sequence == gatewayLifecycleIntentSeq.get() && callerIsCurrent() }

  private fun launchGatewayLifecycle(
    isCurrent: () -> Boolean = gatewayLifecycleIntent(),
    block: () -> Unit,
  ) {
    val guardedBlock = {
      synchronized(gatewayLifecycleIntentLock) {
        try {
          if (isCurrent()) block()
        } finally {
          requestBackgroundGatewayReconciliation()
        }
      }
    }
    if (gatewaySwitchMutex.tryLock()) {
      try {
        guardedBlock()
      } finally {
        gatewaySwitchMutex.unlock()
      }
    } else {
      scope.launch { gatewaySwitchMutex.withLock { guardedBlock() } }
    }
  }

  // connect() already replaces each role's socket. A later reconnect() can
  // retire a replacement that published hello while the other role was starting.
  private fun connectWithAuth(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
    beforeConnect: () -> Unit = {},
  ): Boolean =
    runGatewayConnectOperation {
      beforeConnect()
      activeGatewayConnection?.bootstrapHandoff?.invalidate()
      val tls = connectionManager.resolveTlsParams(endpoint)
      val connection = GatewayConnectionContext(auth, acceptedConnectAttempt.value, tls)
      activeGatewayConnection = connection
      connection.attempt?.operatorReady?.value = null
      val storedOperatorEntry = loadStoredRoleDeviceAuthEntry(endpoint, "operator")
      refreshGatewayControlPage(endpoint)
      val operatorAuth =
        resolveOperatorSessionConnectAuth(
          auth = auth,
          storedOperatorToken = storedOperatorEntry?.token,
        )
      if (operatorAuth == null) {
        updateStatus {
          operatorConnected = false
          operatorStatusText = "Offline"
          operatorConnectionProblem = null
        }
        operatorSession.disconnect()
      } else {
        connection.operatorConnectAdmitted = true
        operatorSession.connect(
          endpoint,
          operatorAuth.token,
          operatorAuth.bootstrapToken,
          operatorAuth.password,
          operatorConnectOptions(auth, storedOperatorEntry),
          tls,
          onReady = { publishOperatorReadiness(connection) },
        )
      }
      connectNodeSession(endpoint, auth, tls, connectionManager.buildNodeConnectOptions())
    }

  private fun gatewayIngressAuthorization(endpoint: GatewayEndpoint): GatewayIngressAuthorization? = browserAuthorization(endpoint) ?: prefs.gatewayProxyAuthorization(endpoint)

  private fun browserAuthorization(endpoint: GatewayEndpoint): GatewayIngressAuthorization? = browserSessions?.authorization(endpoint)?.takeIf { prefs.gatewayProxyPrincipal(endpoint.stableId) == null }

  private fun browserDeviceCredentialScope(endpoint: GatewayEndpoint): String =
    if (connectionManager.resolveTlsParams(endpoint) == null) {
      endpoint.stableId
    } else {
      browserAuthorization(endpoint)?.deviceCredentialScope(endpoint.stableId) ?: endpoint.stableId
    }

  private fun operatorConnectOptions(
    auth: GatewayConnectAuth,
    storedOperatorEntry: DeviceAuthEntry?,
  ): GatewayConnectOptions =
    connectionManager.buildOperatorConnectOptions(
      scopes =
        operatorConnectScopesForAuth(
          usesStoredDeviceToken = operatorSessionUsesStoredDeviceToken(auth, storedOperatorEntry?.token),
          storedOperatorScopes = storedOperatorEntry?.scopes,
        ),
    )

  private fun connectNodeSession(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
    tls: GatewayTlsParams?,
    options: GatewayConnectOptions,
  ) {
    lastNodeConnectOptions = options
    nodeSession.connect(
      endpoint,
      auth.token,
      auth.bootstrapToken,
      auth.password,
      options,
      tls,
      bootstrapHandoff = auth.bootstrapHandoff,
      onReady =
        tls?.takeIf { it.expectedFromSetupCode && browserSessions?.pending(endpoint.stableId)?.replacement == null }?.expectedFingerprint?.let { fingerprint ->
          { scope.launch(Dispatchers.IO) { prefs.promoteGatewaySetupTlsFingerprint(endpoint.stableId, fingerprint) } }
        },
    )
  }

  // Auth reset waits for claimed connection starts before disconnecting. Session calls stay outside
  // this monitor because GatewaySession invokes callbacks while holding its own lifecycle monitor.
  private inline fun runGatewayConnectOperation(block: () -> Unit): Boolean {
    synchronized(gatewayAuthLifecycleLock) {
      if (gatewayAuthResetInProgress) return false
      if (gatewayConnectOperationsInFlight == 0) {
        gatewayConnectOperationsDrained = CompletableDeferred()
      }
      gatewayConnectOperationsInFlight += 1
    }
    try {
      block()
      return true
    } finally {
      val drained =
        synchronized(gatewayAuthLifecycleLock) {
          gatewayConnectOperationsInFlight -= 1
          gatewayConnectOperationsDrained.takeIf { gatewayConnectOperationsInFlight == 0 }
        }
      drained?.complete(Unit)
    }
  }

  private fun beginConnect(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
    intent: GatewayConnectionOperation,
  ) {
    synchronized(gatewayAuthLifecycleLock) {
      if (gatewayAuthResetInProgress) return
    }
    // A user-selected connect target must never inherit notification content from another gateway.
    if (gatewayDefaultAgentStableId?.let { it != endpoint.stableId } == true) {
      updateGatewayDefaultAgentId(null)
    }
    notificationOutbox.clear()
    invalidateNodeCapabilityApprovalState()
    val connectAttemptId = beginConnectAttempt(endpoint, intent)
    connectingEndpoint = endpoint
    sideChats.retire()
    chat.onGatewayScopeChanging()
    val attempt = checkNotNull(acceptedConnectAttempt.value)
    val restoration = scope.launch(start = CoroutineStart.LAZY) { chat.restoreSelectedGatewayOfflineState() }
    attempt.chatRestoration = restoration
    restoration.invokeOnCompletion {
      synchronized(gatewayLifecycleIntentLock) {
        if (acceptedConnectAttempt.value === attempt) publishGatewayConnectionHandoff()
      }
    }
    // The real local-hydration job belongs to this attempt, independently of TLS admission.
    // Do not hold the switch mutex or prevent a trust decision while the local cache loads.
    restoration.start()
    beginGatewayTlsCheck(endpoint, auth, intent, connectAttemptId)
  }

  private fun beginGatewayTlsCheck(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
    intent: GatewayConnectionOperation,
    connectAttemptId: Long,
    rediscovered: GatewayEndpoint? = null,
  ) {
    _pendingGatewayTrust.value = null
    val tls = connectionManager.resolveTlsParams(endpoint)
    val browserTarget = intent.browserTarget
    if (browserTarget != null) {
      if (tls == null || runCatching { gatewayProxyDestination(endpoint) }.getOrNull() != browserTarget) {
        clearAcceptedConnectAttempt()
        return
      }
      val trust = if (tls.expectedFingerprint.isNullOrBlank()) null else CompletableDeferred<Boolean>()
      checkNotNull(acceptedConnectAttempt.value).browserTrust = trust
      intent.awaitBrowserTrust = { trust?.await() != false && intent.callerIsCurrent() && isCurrentConnectAttempt(connectAttemptId) }
    }
    // Basic auth requires platform trust, but an existing pin still needs explicit replacement.
    if (tls?.requireSystemTrust == true && tls.expectedFingerprint.isNullOrBlank()) {
      registerGateway(endpoint)
      connectAfterTlsCheckLocked(endpoint = endpoint, auth = auth, connectAttemptId = connectAttemptId)
      return
    }
    if (tls != null && (!tls.expectedFromSetupCode || browserTarget != null)) {
      val storedFingerprint = tls.expectedFingerprint
      intent.handedOff = true
      if (intent.manualTlsTrust && storedFingerprint == null) {
        launchGatewayLifecycle({ isCurrentConnectAttempt(connectAttemptId) }) {
          finishGatewayConnectionOperation(intent)
          setStandaloneGatewayStatus(gatewayTlsProbeFailureMessage(GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT), operation = intent)
          publishGatewayTrustPromptIfCurrent(
            connectAttemptId = connectAttemptId,
            prompt =
              GatewayTrustPrompt(
                endpoint = endpoint,
                fingerprintSha256 = null,
                auth = auth,
                probeFailure = GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT,
              ),
          )
        }
        return
      }
      tlsProbeJob =
        scope.launch {
          val (probedEndpoint, tlsProbe) =
            try {
              val target = rediscovered ?: endpoint
              val probe =
                tlsProbeRunner.probe(target.host, target.port) {
                  synchronized(gatewayLifecycleIntentLock) {
                    if (!isCurrentConnectAttempt(connectAttemptId)) throw CancellationException("Gateway request superseded")
                    // Actual TLS probing has its own network deadline. Keep this operation's
                    // admission budget for the lifecycle queue after the probe returns.
                    intent.waitingForAdmission = false
                    setStandaloneGatewayStatus("Verify gateway TLS fingerprint…", operation = intent)
                  }
                }
              if (rediscovered != null && !probe.matchesPin(storedFingerprint)) {
                endpoint to tlsProbeRunner.probe(endpoint.host, endpoint.port)
              } else {
                target to probe
              }
            } catch (error: Throwable) {
              synchronized(gatewayLifecycleIntentLock) {
                if (isCurrentConnectAttempt(connectAttemptId)) clearAcceptedConnectAttempt()
                finishGatewayConnectionOperation(intent)
              }
              throw error
            }
          synchronized(gatewayLifecycleIntentLock) {
            if (!isCurrentConnectAttempt(connectAttemptId)) return@launch
            intent.waitingForAdmission = true
            publishGatewayAdmission(intent, waitingForCleanup = intent.deadlineExpired)
          }
          // Once admitted, TLS is owned by this attempt rather than its superseded UI caller.
          launchGatewayLifecycle({ isCurrentConnectAttempt(connectAttemptId) }) {
            finishGatewayConnectionOperation(intent)
            if (!isCurrentConnectAttempt(connectAttemptId)) return@launchGatewayLifecycle
            val decision =
              if (browserTarget != null && storedFingerprint != null && tlsProbe.fingerprintSha256 == null) {
                GatewayTlsTrustDecision.Failed(tlsProbe.failure ?: GatewayTlsProbeFailure.TLS_UNAVAILABLE)
              } else {
                decideGatewayTlsTrust(
                  storedFingerprint = storedFingerprint,
                  systemTrustCandidate = isGatewayTlsSystemTrustCandidate(endpoint.host),
                  probeResult = tlsProbe,
                  previouslyConnected =
                    prefs.gatewayRegistry.entries.value
                      .any { it.stableId == endpoint.stableId && it.lastConnectedAtMs > 0L },
                )
              }
            when (decision) {
              GatewayTlsTrustDecision.SystemTrusted -> {
                // Automatic platform trust only applies where no user-accepted pin exists.
                // Replacing a pin always requires explicit confirmation in the trust prompt.
                registerGateway(endpoint)
                connectAfterTlsCheckLocked(endpoint = endpoint, auth = auth, connectAttemptId = connectAttemptId)
              }

              is GatewayTlsTrustDecision.PinnedTrust -> {
                connectAfterTlsCheckLocked(endpoint = probedEndpoint, auth = auth, connectAttemptId = connectAttemptId)
              }

              is GatewayTlsTrustDecision.PromptRequired -> {
                if (tls.expectedFromSetupCode) {
                  clearAcceptedConnectAttempt()
                  val problem = gatewayConnectionProblem(gatewaySetupTlsMismatchError(), true, endpoint)
                  setStandaloneGatewayStatus(problem.message, problem, operation = intent)
                  return@launchGatewayLifecycle
                }
                setStandaloneGatewayStatus(
                  decision.probeFailure?.let(::gatewayTlsProbeFailureMessage) ?: "Verify gateway TLS fingerprint…",
                  operation = intent,
                )
                publishGatewayTrustPromptIfCurrent(
                  connectAttemptId = connectAttemptId,
                  prompt =
                    GatewayTrustPrompt(
                      endpoint = endpoint,
                      fingerprintSha256 = decision.fingerprintSha256,
                      auth = auth,
                      previousFingerprintSha256 = decision.previousFingerprintSha256,
                      probeFailure = decision.probeFailure,
                      systemTrustAvailable = decision.systemTrustAvailable,
                      systemTrustLost = decision.systemTrustLost,
                    ),
                )
              }

              is GatewayTlsTrustDecision.Failed -> {
                clearAcceptedConnectAttempt()
                val problem =
                  when (decision.reason) {
                    GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE -> gatewayConnectionProblem(gatewayNetworkConnectError(), false, endpoint)
                    GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT -> gatewayConnectionProblem(gatewayNetworkConnectError(timedOut = true).copy(message = gatewayTlsTimeoutText.source), false, endpoint).copy(reason = GATEWAY_TLS_HANDSHAKE_TIMEOUT_REASON)
                    GatewayTlsProbeFailure.TLS_UNAVAILABLE -> null
                  }
                setStandaloneGatewayStatus(problem?.message ?: gatewayTlsProbeFailureMessage(decision.reason), problem, operation = intent)
              }
            }
          }
        }
      return
    }

    finishGatewayConnectionOperation(intent)
    connectAfterTlsCheckLocked(endpoint = endpoint, auth = auth, connectAttemptId = connectAttemptId)
  }

  private fun beginConnectAttempt(
    endpoint: GatewayEndpoint,
    operation: GatewayConnectionOperation? = null,
  ): Long {
    pendingForegroundReconnectId = null
    clearAcceptedConnectAttempt()
    activeGatewayConnection?.bootstrapHandoff?.invalidate()
    preferredGatewayReconnectSuppressed = false
    secondaryGatewayConnectionsEnabled = true
    return connectAttemptSeq.incrementAndGet().also {
      acceptedConnectAttempt.value = GatewayConnectAttempt(it, endpoint).apply { this.operation = operation }
    }
  }

  private fun clearAcceptedConnectAttempt() =
    synchronized(gatewayLifecycleIntentLock) {
      val attempt = acceptedConnectAttempt.value
      acceptedConnectAttempt.value = null
      attempt?.browserTrust?.complete(false)
      attempt?.chatRestoration?.cancel()
      // Retiring the target also retires its TLS presentation, even if replacement disappears while queued.
      if (attempt != null) synchronized(gatewayStatusLock) { gatewayStandaloneDisplay = null }
      tlsProbeJob?.cancel()
      tlsProbeJob = null
      tlsProbeRunner.cancel()
      attempt?.operation?.let { finishGatewayConnectionOperation(it) }
      _pendingGatewayTrust.value = null
      connectingEndpoint = null
    }

  private fun isCurrentConnectAttempt(connectAttemptId: Long): Boolean = acceptedConnectAttempt.value?.id == connectAttemptId && connectAttemptSeq.get() == connectAttemptId

  private fun publishOperatorReadiness(connection: GatewayConnectionContext) {
    // Called under the session lock: read the published owner without reversing the runtime/session lock order.
    val attempt = connection.attempt ?: return
    if (activeGatewayConnection !== connection || acceptedConnectAttempt.value !== attempt) return
    attempt.operatorReady.value = operatorSession.captureRequestLease(attempt.endpoint.stableId)
  }

  private fun publishGatewayTrustPromptIfCurrent(
    connectAttemptId: Long,
    prompt: GatewayTrustPrompt,
  ): Boolean =
    synchronized(gatewayAuthLifecycleLock) {
      if (gatewayAuthResetInProgress || !isCurrentConnectAttempt(connectAttemptId)) return@synchronized false
      _pendingGatewayTrust.value = prompt
      true
    }

  private fun refreshGatewayControlPage(
    endpoint: GatewayEndpoint? = connectedEndpoint,
    operatorReady: Boolean = false,
    browserFocusAvailable: Boolean = false,
  ) {
    if (endpoint == null) {
      _gatewayControlPage.value = null
      return
    }
    val connection = activeGatewayConnection
    val gatewayScope = captureGatewayDataScope()
    val lease = if (operatorReady) operatorSession.captureRequestLease(endpoint.stableId) else null
    val grantedScopes = _operatorScopes.value
    val client = connectionManager.buildOperatorConnectOptions().client
    lateinit var page: GatewayControlPage

    fun withCurrentCredential(action: (NativeControlUiCredential) -> JsonObject): JsonObject {
      val currentLease = checkNotNull(lease) { "Reconnect the app to authenticate this page" }
      var result: JsonObject? = null
      // Preserve session -> runtime lock order, including the older UI bootstrap.
      val committed =
        currentLease.commitIfCurrent {
          synchronized(gatewayDataScopeLock) {
            val isCurrentPage = {
              connection != null && activeGatewayConnection === connection &&
                gatewayScope != null && isGatewayDataScopeCurrent(gatewayScope) &&
                _gatewayControlPage.value === page && _operatorScopes.value == grantedScopes
            }
            check(isCurrentPage()) { "Reconnect the app to authenticate this page" }
            val currentCredential = {
              currentLease.controlUiCredential ?: NativeControlUiCredential.DeviceToken(
                checkNotNull(loadStoredRoleDeviceAuthEntry(endpoint, "operator")?.token) {
                  "Reconnect the app to restore its paired device access"
                },
              )
            }
            val credential = currentCredential()
            val value = action(credential)
            check(isCurrentPage() && currentCredential() == credential) { "Native device access changed; reconnect" }
            result = value
          }
        }
      check(committed) { "Reconnect the app to authenticate this page" }
      return checkNotNull(result)
    }
    page =
      GatewayControlPage(
        baseUrl = gatewayControlPageBaseUrl(endpoint),
        // Reflect the admitted connection's TLS, not merely a saved preference:
        // an active pin must gate embedded auth; a saved-but-inactive pin must not.
        tlsFingerprintSha256 = connection?.tls?.expectedFingerprint,
        connectAuth = { nonce, signedAt ->
          withCurrentCredential { credential ->
            buildNativeControlUiConnectAuth(identityStore, client, grantedScopes, credential, nonce, signedAt)
          }
        },
        browserFocusAvailable = browserFocusAvailable,
        legacyAuth = {
          withCurrentCredential { credential ->
            buildJsonObject {
              // v2026.9.6 UI only understands these shipped shared-auth fields.
              // A device grant cannot authenticate another browser identity.
              when (credential) {
                is NativeControlUiCredential.Token -> put("token", JsonPrimitive(credential.value))
                is NativeControlUiCredential.Password -> put("password", JsonPrimitive(credential.value))
                is NativeControlUiCredential.DeviceToken -> Unit
              }
            }
          }
        },
      )
    _gatewayControlPage.value = page
  }

  private fun connectAfterTlsCheckLocked(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth,
    connectAttemptId: Long,
  ) {
    // Trust approval continues the accepted attempt instead of retiring its waiting callers.
    if (!isCurrentConnectAttempt(connectAttemptId)) return
    connectWithAuth(endpoint = endpoint, auth = auth) {
      acceptedConnectAttempt.value?.browserTrust?.complete(true)
      connectedEndpoint = endpoint
      connectingEndpoint = null
      updateStatus {
        operatorConnectionProblem = null
        nodeConnectionProblem = null
        operatorStatusText = "Connecting…"
        nodeStatusText = "Connecting…"
      }
    }
  }

  fun connect(
    endpoint: GatewayEndpoint,
    auth: GatewayConnectAuth? = null,
  ) {
    val intent = beginGatewayReplacementOperation { true } ?: return
    launchConnect(endpoint, explicitAuth = auth, intent = intent)
  }

  private fun launchConnect(
    endpoint: GatewayEndpoint,
    explicitAuth: GatewayConnectAuth?,
    intent: GatewayConnectionOperation,
  ) {
    scope.launch { connectGateway(endpoint, explicitAuth, intent) }
  }

  internal fun resolveGatewayConnectAuth(
    endpoint: GatewayEndpoint,
    explicitAuth: GatewayConnectAuth? = null,
  ): GatewayConnectAuth {
    val pending = browserSessions?.pending(endpoint.stableId)
    val staged = pending?.replacement
    if (staged != null) {
      val handoff =
        staged.bootstrapToken?.let {
          ai.openclaw.app.gateway.GatewayBootstrapHandoff {
            if (pending.replacement !== staged) return@GatewayBootstrapHandoff false
            pending.replacement = staged.copy(bootstrapToken = null)
            true
          }
        }
      return GatewayConnectAuth(staged.token, staged.bootstrapToken, staged.password, handoff)
    }
    val auth =
      explicitAuth
        ?: prefs.loadGatewayCredentials(endpoint.stableId).let { credentials ->
          GatewayConnectAuth(
            token = credentials.token,
            bootstrapToken = credentials.bootstrapToken,
            password = credentials.password,
          )
        }
    val bootstrap = auth.bootstrapToken?.trim()?.takeIf { it.isNotEmpty() } ?: return auth
    return auth.copy(
      bootstrapHandoff = prefs.prepareGatewayBootstrapHandoff(endpoint.stableId, bootstrap, allowStoredTokenRecovery = explicitAuth == null),
    )
  }

  private fun currentGatewayTrustAttempt(prompt: GatewayTrustPrompt): Long? = acceptedConnectAttempt.value?.id?.takeIf { _pendingGatewayTrust.value === prompt && isCurrentConnectAttempt(it) }

  fun acceptGatewayTrustPrompt(
    prompt: GatewayTrustPrompt,
    manualFingerprint: String? = null,
  ) {
    val acceptedFingerprint =
      normalizeGatewayTlsFingerprintInput(
        prompt.fingerprintSha256 ?: manualFingerprint ?: return,
      ) ?: return
    continueGatewayTrustPrompt(prompt) {
      prefs.saveGatewayTlsFingerprint(prompt.endpoint.stableId, acceptedFingerprint)
    }
  }

  fun useSystemGatewayTrustPrompt(prompt: GatewayTrustPrompt) {
    if (!prompt.systemTrustAvailable) return
    continueGatewayTrustPrompt(prompt) { prefs.clearGatewayTlsFingerprint(prompt.endpoint.stableId) }
  }

  private fun continueGatewayTrustPrompt(
    prompt: GatewayTrustPrompt,
    persistTrust: () -> Unit,
  ) {
    synchronized(gatewayLifecycleIntentLock) {
      val connectAttemptId = currentGatewayTrustAttempt(prompt) ?: return
      val attempt = acceptedConnectAttempt.value ?: return
      // Repeated taps cannot replace an already queued continuation or abandon its deadline.
      if (attempt.operation != null) return
      val intent = beginGatewayConnectionOperation { true } ?: return
      attempt.operation = intent
      intent.handedOff = true
      launchGatewayLifecycle({ isCurrentConnectAttempt(connectAttemptId) }) {
        finishGatewayConnectionOperation(intent)
        if (_pendingGatewayTrust.value !== prompt) return@launchGatewayLifecycle
        _pendingGatewayTrust.value = null
        persistTrust()
        registerGateway(prompt.endpoint)
        connectAfterTlsCheckLocked(endpoint = prompt.endpoint, auth = prompt.auth, connectAttemptId = connectAttemptId)
      }
    }
  }

  fun declineGatewayTrustPrompt(prompt: GatewayTrustPrompt) {
    synchronized(gatewayLifecycleIntentLock) {
      currentGatewayTrustAttempt(prompt) ?: return
      // Identity and its modal presentation retire together, before another intent can be admitted.
      advanceGatewayLifecycleIntent()
      connectAttemptSeq.incrementAndGet()
      setStandaloneGatewayStatus("Offline")
    }
  }

  private fun gatewayTlsProbeFailureMessage(failure: GatewayTlsProbeFailure): String =
    when (failure) {
      GatewayTlsProbeFailure.TLS_UNAVAILABLE -> gatewayTlsUnavailableText.source
      GatewayTlsProbeFailure.TLS_HANDSHAKE_TIMEOUT -> gatewayTlsTimeoutText.source
      GatewayTlsProbeFailure.ENDPOINT_UNREACHABLE -> gatewayTlsUnreachableText.source
    }

  private fun hasRecordAudioPermission(): Boolean = appContext.hasPermission(Manifest.permission.RECORD_AUDIO)

  private fun loadStoredRoleDeviceAuthEntry(
    endpoint: GatewayEndpoint,
    role: String,
  ): DeviceAuthEntry? {
    val deviceId = identityStore.loadOrCreate().deviceId
    return deviceAuthStore.loadEntry(browserDeviceCredentialScope(endpoint), deviceId, role)
  }

  private fun maybeStartOperatorSessionAfterNodeConnect(
    endpoint: GatewayEndpoint,
    connection: GatewayConnectionContext,
  ) {
    // Node callbacks hold their session lock. Read auth off that callback, then
    // revalidate its captured connection before taking the other role's session lock.
    scope.launch {
      if (activeGatewayConnection !== connection) return@launch
      val auth = connection.auth
      val storedOperatorEntry = loadStoredRoleDeviceAuthEntry(endpoint, "operator")
      val operatorAuth =
        resolveOperatorSessionConnectAuth(auth, storedOperatorEntry?.token) ?: return@launch
      launchGatewayLifecycle({ activeGatewayConnection === connection && connectedEndpoint?.stableId == endpoint.stableId }) {
        if (connection.operatorConnectAdmitted) return@launchGatewayLifecycle
        runGatewayConnectOperation {
          connection.operatorConnectAdmitted = true
          updateStatus {
            operatorStatusText = "Connecting…"
            operatorConnectionProblem = null
          }
          operatorSession.connect(
            endpoint,
            operatorAuth.token,
            operatorAuth.bootstrapToken,
            operatorAuth.password,
            operatorConnectOptions(auth, storedOperatorEntry),
            connectionManager.resolveTlsParams(endpoint),
            onReady = { publishOperatorReadiness(connection) },
          )
        }
      }
    }
  }

  internal suspend fun signOutBrowserSession(
    target: okhttp3.HttpUrl,
    retry: Boolean,
    clearComposer: suspend (String) -> Unit = {},
  ) {
    val owner = checkNotNull(browserSessions)
    gatewaySwitchMutex.withLock {
      val origin = target.browserSessionOrigin()
      if (retry) {
        for (entry in prefs.gatewayRegistry.entries.value) {
          val id = entry.stableId
          if (entry.browserOrigin() != origin || !prefs.hasStagedProxyEdit(id)) continue
          clearBrowserGatewayData(id, null, clearComposer)
          check(prefs.finishBrowserProxyEdit(id, activate = true))
          owner.forgetGateway(id, prefs.gatewayRegistry.entries.value, ::usesBrowserIdentity)
        }
        if (owner.resumeAdmission(target) { id, scope -> browserAccountCleanup(target, id, scope, clearComposer).invoke() }) return@withLock
      }
      if (origin !in owner.pendingSignOuts.value) {
        if (retry) return@withLock
        withContext(Dispatchers.Main.immediate) { owner.signOut(target, pendingCleanup = true) }
      }
      drainBrowserConnections(target, operation = null)
      browserAccountCleanup(target, null, null, clearComposer).invoke()
      withContext(Dispatchers.Main.immediate) { owner.finishSignOut(target) }
    }
  }

  internal suspend fun drainBrowserConnections(
    target: okhttp3.HttpUrl,
    operation: GatewayConnectionOperation?,
  ) {
    val origin = target.browserSessionOrigin()

    fun matches(endpoint: GatewayEndpoint?): Boolean =
      endpoint != null && connectionManager.resolveTlsParams(endpoint) != null &&
        gatewayRegistryEntry(endpoint, null).browserOrigin() == origin && usesBrowserIdentity(endpoint.stableId)
    val retiring =
      synchronized(gatewayLifecycleIntentLock) {
        if (operation != null && !operation()) return
        val primary = matches(connectedEndpoint) || matches(connectingEndpoint)
        if (primary) {
          preferredGatewayReconnectSuppressed = true
          if (operation == null) advanceGatewayLifecycleIntent()
          disconnect(retireRunState = true)
        }
        val secondary = secondaryOperatorSessions.filterValues { matches(it.endpoint) }.keys.mapNotNull(::disconnectSecondaryGatewayConnection)
        if (primary) secondary + listOf(operatorSession, nodeSession) else secondary
      }
    retiring.forEach { it.disconnectAndJoin() }
  }

  private fun usesBrowserIdentity(stableId: String): Boolean = prefs.usesBrowserIdentity(stableId, browserSessions?.isPending(stableId) == true)

  internal fun browserAccountCleanup(
    target: okhttp3.HttpUrl,
    selected: String?,
    keepScope: String?,
    clearComposer: suspend (String) -> Unit,
  ): suspend () -> Unit {
    val origin = target.browserSessionOrigin()
    val ids =
      prefs.gatewayRegistry.entries.value.mapNotNull { entry ->
        entry.stableId.takeIf { it == selected || (entry.browserOrigin() == origin && usesBrowserIdentity(it)) }
      }
    return { for (id in ids) clearBrowserGatewayData(id, keepScope, clearComposer) }
  }

  private suspend fun clearBrowserGatewayData(
    stableId: String,
    keepScope: String?,
    clearComposer: suspend (String) -> Unit,
  ) {
    clearComposer(stableId)
    clearGatewayChat(stableId)
    deviceAuthStore.clearGateway(stableId, keepScope)
  }

  private suspend fun clearGatewayChat(stableId: String) {
    chat.clearGatewayCache(stableId) {
      clientDatabases.commitGatewayRemoval(stableId, requireCacheRemoval = true)
      externalTranscriptCache?.clearGateway(stableId)
    }
  }

  private fun hasBrowserAccount(
    stableId: String,
    signedOutOnly: Boolean = false,
  ): Boolean {
    val owner = browserSessions ?: return false
    if (!owner.hasConfiguredOrigins()) return false
    val saved =
      prefs.gatewayRegistry.entries.value
        .firstOrNull { it.stableId == stableId } ?: return false
    val origin = saved.browserOrigin() ?: return false
    if (signedOutOnly && origin in owner.signedInOrigins.value) return false
    return owner.ownsAccountData(origin) && usesBrowserIdentity(stableId)
  }

  private suspend fun cancelPendingBrowserLogin(stableId: String) {
    val owner = browserSessions ?: return
    withContext(Dispatchers.Main.immediate) { owner.pending(stableId)?.let { owner.cancel(it) } }
  }

  private suspend fun saveProxyChange(
    endpoint: GatewayEndpoint,
    credentials: GatewayProxyCredentials?,
    leavingBrowser: Boolean,
    replacement: GatewayCredentials?,
    clearComposer: suspend (String) -> Unit,
    isCurrent: () -> Boolean,
  ): GatewayProxySaveResult {
    val stableId = endpoint.stableId
    var rollback = false
    return try {
      val saved =
        synchronized(gatewayLifecycleIntentLock) {
          if (!isCurrent()) return GatewayProxySaveResult.FAILED
          prefs.saveGatewayProxyCredentials(endpoint, credentials, stageBrowserExit = leavingBrowser, replacement = replacement)
        }
      if (saved != GatewayProxySaveResult.SAVED) return saved
      rollback = leavingBrowser && replacement == null
      cancelPendingBrowserLogin(stableId)
      if (!leavingBrowser) return saved
      if (!isCurrent()) return GatewayProxySaveResult.FAILED
      if (replacement != null) {
        if (!resetGatewaySetupAuthLocked(stableId, isCurrent, keepCommittedLogin = true)) return GatewayProxySaveResult.FAILED
        clearComposer(stableId)
      } else {
        clearBrowserGatewayData(stableId, null) { id ->
          clearComposer(id)
          rollback = false
        }
      }
      synchronized(gatewayLifecycleIntentLock) {
        if (!isCurrent()) return GatewayProxySaveResult.FAILED
        if (!prefs.finishBrowserProxyEdit(stableId, activate = true)) return GatewayProxySaveResult.FAILED
      }
      browserSessions?.forgetGateway(stableId, prefs.gatewayRegistry.entries.value, ::usesBrowserIdentity)
      GatewayProxySaveResult.SAVED
    } catch (cancelled: CancellationException) {
      rollback = false
      throw cancelled
    } catch (_: Exception) {
      GatewayProxySaveResult.FAILED
    } finally {
      if (rollback) prefs.finishBrowserProxyEdit(stableId, activate = false)
    }
  }

  fun disconnect() = disconnectGatewayLifecycle(retireRunState = false)

  fun prepareForGatewaySetup() = disconnectGatewayLifecycle(retireRunState = true)

  private fun disconnectGatewayLifecycle(retireRunState: Boolean) {
    synchronized(gatewayLifecycleIntentLock) {
      preferredGatewayReconnectSuppressed = true
      secondaryGatewayConnectionsEnabled = false
      advanceGatewayLifecycleIntent()
      disconnectSecondaryGatewayConnections()
      disconnect(retireRunState)
      requestBackgroundGatewayReconciliation()
    }
  }

  /** Explicit target actions resume its retained pause; foreground and network wakes do not. */
  private fun resumeSecondaryProxyConnectionLocked(stableId: String) {
    val runtime = secondaryOperatorSessions[stableId] ?: return
    if (!runtime.proxyReconnectPaused) return
    secondaryOperatorSessions[stableId] = runtime.copy(endpoint = null, proxyReconnectPaused = false)
    runtime.session.disconnect()
  }

  private fun disconnectSecondaryGatewayConnections() {
    secondaryOperatorSessions.keys.forEach { disconnectSecondaryGatewayConnection(it) }
  }

  // Retain stopped sessions so auth reset and Forget can join accepted token writes before erasing them.
  private fun disconnectSecondaryGatewayConnection(stableId: String): GatewaySession? =
    synchronized(gatewayLifecycleIntentLock) {
      val runtime = secondaryOperatorSessions[stableId] ?: return@synchronized null
      if (runtime.endpoint != null) {
        secondaryOperatorSessions[stableId] = runtime.copy(endpoint = null)
        runtime.session.disconnect()
      }
      runtime.session
    }

  private fun disconnect(retireRunState: Boolean) {
    if (wearRealtimeTalkControllerLazy.isInitialized()) wearRealtimeTalkController.abort()
    prepareDisconnect(retireRunState)
    operatorSession.disconnect()
    nodeSession.disconnect()
  }

  private fun proxyReconnectPaused(): Boolean =
    connectedEndpoint?.let { endpoint ->
      listOfNotNull(operatorConnectionProblem, nodeConnectionProblem).any { problem ->
        problem.pauseReconnect && (problem.code?.startsWith("PROXY_") == true || prefs.hasGatewayProxyCredentials(endpoint.stableId))
      }
    } == true

  internal fun matchesGatewayProxyEditDestination(endpoint: GatewayEndpoint): Boolean {
    val current = resolveGatewaySwitchEndpoint(endpoint.stableId) ?: return false
    return current.host.equals(endpoint.host, ignoreCase = true) && current.port == endpoint.port &&
      current.contextPath == endpoint.contextPath && current.tlsEnabled == endpoint.tlsEnabled
  }

  /** Replaces proxy login after the old physical sockets and accepted token writes drain. */
  internal suspend fun updateGatewayProxyCredentials(
    endpoint: GatewayEndpoint,
    credentials: GatewayProxyCredentials?,
    clearComposer: suspend (String) -> Unit = {},
    isCurrent: () -> Boolean = { true },
  ): GatewayProxySaveResult {
    val stableId = endpoint.stableId
    // Refuse an account switch before retiring any live connection; the durable write rechecks.
    if (prefs.gatewayProxyPrincipal(stableId)?.admits(credentials) == false) return GatewayProxySaveResult.ACCOUNT_LOCKED
    val intent =
      synchronized(gatewayLifecycleIntentLock) {
        if (!isCurrent() || !matchesGatewayProxyEditDestination(endpoint)) return GatewayProxySaveResult.FAILED
        // Reuse Add Gateway's admitted owner instead of retiring its captured generation.
        if (isCurrent is GatewayConnectionOperation) {
          beginGatewayReplacementOperation(isCurrent) ?: return GatewayProxySaveResult.FAILED
        } else {
          gatewayLifecycleIntent(advanceGatewayLifecycleIntent(retiringGatewayId = stableId), isCurrent)
        }
      }
    return gatewaySwitchMutex.withLock {
      if (!intent() || !matchesGatewayProxyEditDestination(endpoint)) return@withLock GatewayProxySaveResult.FAILED
      val active = connectedEndpoint?.stableId == stableId || connectingEndpoint?.stableId == stableId
      disconnectSecondaryGatewayConnection(stableId)?.disconnectAndJoin()
      if (active) drainPrimaryGatewaySessions()
      val saved =
        saveProxyChange(endpoint, credentials, hasBrowserAccount(stableId), null, clearComposer) {
          intent() && matchesGatewayProxyEditDestination(endpoint)
        }
      synchronized(gatewayLifecycleIntentLock) {
        if (!intent() || !matchesGatewayProxyEditDestination(endpoint)) return@synchronized GatewayProxySaveResult.FAILED
        if (saved == GatewayProxySaveResult.SAVED) resumeSecondaryProxyConnectionLocked(stableId)
        if (active) {
          // Even failed durable writes must resume the old record, never a staged password.
          connectWithAuth(endpoint, resolveGatewayConnectAuth(endpoint)) { beginConnectAttempt(endpoint) }
        }
        requestBackgroundGatewayReconciliation()
        saved
      }
    }
  }

  suspend fun forgetGateway(
    stableId: String,
    isCurrent: () -> Boolean = { true },
  ): Boolean {
    val intent =
      synchronized(gatewayLifecycleIntentLock) {
        if (!isCurrent()) return false
        gatewayLifecycleIntent(advanceGatewayLifecycleIntent(retiringGatewayId = stableId.trim()), isCurrent)
      }
    return gatewaySwitchMutex.withLock {
      if (!intent()) false else forgetGatewayLocked(stableId)
    }
  }

  private suspend fun forgetGatewayLocked(stableId: String): Boolean {
    val normalized = stableId.trim()
    if (normalized.isEmpty()) return false
    val wasActive = prefs.gatewayRegistry.activeStableId.value == normalized
    return withGatewayAuthReset {
      disconnectSecondaryGatewayConnection(normalized)?.disconnectAndJoin()
      if (connectedEndpoint?.stableId == normalized) {
        disconnectAndJoin()
      } else if (wasActive) {
        prepareDisconnect(retireRunState = true)
      }
      drainIdleGatewaySessionTails()
      val removalStaged =
        runCatching { clientDatabases.stageGatewayRemoval(normalized) }
          .onFailure { err ->
            Log.e("OpenClawRuntime", "Failed to stage forgotten gateway data removal", err)
            setStandaloneGatewayStatus("Failed: couldn't prepare offline gateway cleanup. Retry forget.")
          }.isSuccess
      if (!removalStaged) return false
      val authRetired =
        runCatching {
          // The pending binding must be durable before the tokens that otherwise establish the lock go.
          check(prefs.retireGatewayProxyPassword(normalized)) { "Could not remove saved proxy login" }
          browserSessions?.forgetGateway(normalized, prefs.gatewayRegistry.entries.value, ::usesBrowserIdentity)
          deviceAuthStore.clearGateway(normalized)
          prefs.clearGatewayCredentials(normalized)
          clearAppearancePreferenceOwner(normalized)
          prefs.clearGatewayCustomHeaders(normalized)
          prefs.clearGatewayTlsFingerprint(normalized)
          prefs.clearNotificationForwardingSessionKey(normalized)
          prefs.saveGatewayProfileId(normalized, null)
        }.onFailure { err ->
          runCatching { clientDatabases.cancelGatewayRemoval(normalized) }
          Log.e("OpenClawRuntime", "Failed to retire forgotten gateway authentication", err)
          setStandaloneGatewayStatus("Failed: couldn't clear saved gateway authentication. Retry forget.")
        }.isSuccess
      if (!authRetired) return false
      val cacheCleared =
        runCatching {
          clearGatewayChat(normalized)
          // The proxy account binding outlives a partial forget so leftover chat data stays bound to it.
          check(prefs.clearGatewayProxyCredentials(normalized)) { "Could not remove proxy account binding" }
        }.onFailure { err ->
          Log.e("OpenClawRuntime", "Failed to purge forgotten gateway chat data", err)
          setStandaloneGatewayStatus("Failed: couldn't clear offline gateway data. Retry forget.")
        }.isSuccess
      if (!cacheCleared) return false
      // Publish registry removal only after auth, durable state, and transcripts are gone. Any
      // earlier failure leaves this signed-out registration available for an idempotent retry.
      val registryRemoved =
        runCatching {
          check(prefs.gatewayRegistry.remove(normalized)) { "Failed to persist gateway registry removal" }
        }.fold(
          onSuccess = { true },
          onFailure = { err ->
            runCatching { clientDatabases.cancelGatewayRemoval(normalized) }
            Log.e("OpenClawRuntime", "Failed to commit forgotten gateway registry removal", err)
            setStandaloneGatewayStatus("Failed: couldn't remove the saved gateway. Retry forget.")
            false
          },
        )
      if (!registryRemoved) return false
      secondaryOperatorSessions.remove(normalized)
      true
    }
  }

  private fun recordConnectedGateway() {
    val endpoint = connectedEndpoint ?: return
    registerGateway(endpoint)
    prefs.gatewayRegistry.markConnected(endpoint.stableId, System.currentTimeMillis())
  }

  private fun registerGateway(endpoint: GatewayEndpoint) {
    val existing =
      prefs.gatewayRegistry.entries.value
        .firstOrNull { it.stableId == endpoint.stableId }
    val entry = gatewayRegistryEntry(endpoint, existing)
    prefs.gatewayRegistry.upsert(entry)
    prefs.gatewayRegistry.setActive(endpoint.stableId)
  }

  private suspend fun drainGatewayConnectionsForConnect(
    endpoint: GatewayEndpoint,
    intent: () -> Boolean,
  ): Boolean {
    val retirePrimary: Boolean
    synchronized(gatewayLifecycleIntentLock) {
      if (!intent()) return false
      val currentStableId =
        connectedEndpoint?.stableId
          ?: connectingEndpoint?.stableId
          ?: prefs.gatewayRegistry.activeStableId.value
      retirePrimary = currentStableId != null && currentStableId != endpoint.stableId
      if (retirePrimary) prepareDisconnect(retireRunState = true)
    }
    // The operation's deadline can publish while these drains or the enclosing mutex wait.
    // It must not cancel accepted token persistence or admit another physical connection.
    if (retirePrimary) drainPrimaryGatewaySessions() else drainIdleGatewaySessionTails()
    disconnectSecondaryGatewayConnection(endpoint.stableId)?.disconnectAndJoin()
    return intent()
  }

  private suspend fun disconnectAndJoin() {
    prepareDisconnect(retireRunState = true)
    drainPrimaryGatewaySessions()
  }

  private suspend fun drainIdleGatewaySessionTails() {
    if (connectedEndpoint != null || connectingEndpoint != null) return
    drainPrimaryGatewaySessions()
  }

  private suspend fun drainPrimaryGatewaySessions() {
    // Close both sockets before joining either role's accepted token writes.
    coroutineScope {
      launch { operatorSession.disconnectAndJoin() }
      launch { nodeSession.disconnectAndJoin() }
    }
  }

  private fun prepareDisconnect(retireRunState: Boolean) {
    notificationOutbox.clear()
    synchronized(gatewayLifecycleIntentLock) {
      clearAcceptedConnectAttempt()
      connectAttemptSeq.incrementAndGet()
    }
    synchronized(gatewayDataScopeLock) {
      gatewayDataGeneration += 1
      pendingVoiceWakeChat.value = null
      pendingReopenedChat = null
      if (retireRunState) {
        selectedChatAgentId = null
      }
      clearOperatorGatewayState(retirePendingCronRuns = true)
    }
    if (retireRunState) updateGatewayDefaultAgentId(null)
    invalidateVoiceWakeWordsForGateway()
    sideChats.retire()
    chat.onGatewayScopeChanging(retireRunState)
    stopMessageSpeech()
    micCapture.onGatewayScopeChanging()
    stopActiveVoiceSession()
    talkMode.onGatewayScopeChanging()
    if (voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.onGatewayScopeChanging()
    }
    if (retireRunState) {
      val defaultMainSessionKey = resolveNodeMainSessionKey()
      updateMainSessionKey(defaultMainSessionKey)
      talkMode.setMainSessionKey(defaultMainSessionKey)
    }
    connectedEndpoint = null
    _gatewayControlPage.value = null
    activeGatewayConnection?.bootstrapHandoff?.invalidate()
    activeGatewayConnection = null
    updateStatus {
      operatorConnected = false
      _nodeConnected.value = false
      operatorStatusText = "Offline"
      nodeStatusText = "Offline"
      operatorConnectionProblem = null
      nodeConnectionProblem = null
    }
  }

  internal suspend fun resolveInlineWidgetResource(
    path: String,
    failedResource: ChatWidgetResource?,
  ): ChatWidgetResource? {
    fun currentSurfaceUrls(): ChatWidgetSurfaceUrls =
      ChatWidgetSurfaceUrls(
        node = nodeSession.currentCanvasHostRoute(),
        operator = operatorSession.currentCanvasHostRoute(),
      )

    // Initial loads may use the operator fallback; failures rotate the preferred live route.
    if (failedResource == null) return ChatWidgetUrlResolver.resolvePreferred(currentSurfaceUrls(), path, excluding = null)
    return inlineWidgetRefreshMutex.withLock {
      // Serialize both role sessions so sibling widgets cannot invalidate each other's new token.
      ChatWidgetUrlResolver.resolveAfterFailure(
        target = path,
        failedResource = failedResource,
        currentSurfaceUrls = ::currentSurfaceUrls,
        refreshNodeSurface = nodeSession::refreshCanvasHostRouteIfCurrent,
        refreshOperatorSurface = operatorSession::refreshCanvasHostRouteIfCurrent,
      )
    }
  }

  fun loadCurrentChat(): Unit = chat.loadCurrent(resolveMainSessionKey())

  suspend fun rewindChatAtEntry(entryId: String): SessionRewindResult? = chat.rewindSessionAtEntryResult(chat.sessionKey.value, entryId)

  internal suspend fun forkChatAtEntry(
    entryId: String,
    source: ChatComposerOwner,
    selectionGeneration: Long,
  ): SessionForkResult? {
    val sequence = chatSelectionSeq.get()
    val result = chat.forkSessionAtEntry(source.sessionKey, entryId) ?: return null
    synchronized(gatewayDataScopeLock) {
      if (chatSelectionSeq.get() == sequence && chat.selectionGeneration.value == selectionGeneration) {
        applyChatSessionSelection(result.sessionKey, source.agentId)
      }
    }
    return result
  }

  suspend fun switchChatSessionBranch(leafEntryId: String): Boolean = chat.switchSessionBranch(chat.sessionKey.value, leafEntryId)

  fun switchChatSession(
    sessionKey: String,
    ownerAgentId: String? = null,
  ) {
    synchronized(gatewayDataScopeLock) {
      applyChatSessionSelection(sessionKey, ownerAgentId)
    }
  }

  /** Reopens a chat chosen before process death, unless the user opens another one while the gateway connects. */
  internal suspend fun reopenChatSession(owner: ChatComposerOwner) {
    // Connecting advances chatSelectionSeq by itself, so the sequence cannot tell whether the user chose another chat.
    synchronized(gatewayDataScopeLock) { pendingReopenedChat = owner }
    // Connecting resets the selection, so an earlier switch would not last.
    gatewayConnectionHandoff.first { it.focusedStableId == owner.gatewayStableId && !it.pending }
    synchronized(gatewayDataScopeLock) {
      if (pendingReopenedChat !== owner || connectedEndpoint?.stableId != owner.gatewayStableId) return
      applyChatSessionSelection(owner.sessionKey, owner.agentId)
    }
  }

  private fun applyChatSessionSelection(
    sessionKey: String,
    ownerAgentId: String?,
  ) {
    retirePendingChatSelection()
    chat.switchSession(sessionKey, ownerAgentId)
  }

  fun selectChatAgent(
    agentId: String,
    openMain: Boolean = false,
  ) {
    val normalizedAgentId = agentId.trim()
    if (normalizedAgentId.isEmpty()) return
    val selectionSequence: Long
    val selectionOwner: ChatAgentSessionSelectionOwner
    val selectedMainSessionKey: String
    synchronized(gatewayDataScopeLock) {
      selectionSequence = retirePendingChatSelection()
      selectionOwner = chatAgentSessionSelectionOwner(normalizedAgentId)
      // Agent selection owns every main-session consumer; switching chat alone would
      // leave Talk mode bound to the previous agent.
      selectedChatAgentId = normalizedAgentId
      prepareMainSessionKey(normalizedAgentId, MainSessionUpdate.Select)
      selectedMainSessionKey = mainSessionKey.value
      if (openMain) {
        chat.switchSession(chat.homeSessionKey(normalizedAgentId) ?: "agent:$normalizedAgentId:main", normalizedAgentId)
        return
      }
    }
    scope.launch {
      val selection = chat.resolveSessionSelection(selectionOwner, selectedMainSessionKey) ?: return@launch
      // Validate and commit under the same owner lock as explicit selections.
      synchronized(gatewayDataScopeLock) {
        if (
          chatSelectionSeq.get() != selectionSequence ||
          selectedChatAgentId != normalizedAgentId ||
          chatAgentSessionSelectionOwner(normalizedAgentId) != selectionOwner ||
          mainSessionKey.value != selectedMainSessionKey
        ) {
          return@launch
        }
        chat.restoreSessionSelection(selectionOwner, selection, selectedMainSessionKey)
      }
    }
  }

  internal fun changeNewChatAgent(agentId: String): Boolean =
    synchronized(gatewayDataScopeLock) {
      if (!chat.isUnsentLocalChat()) return false
      retirePendingChatSelection()
      selectedChatAgentId = agentId
      prepareMainSessionKey(agentId, MainSessionUpdate.Select)
      chat.openLocalChat(agentId)
    }

  private fun chatAgentSessionSelectionOwner(agentId: String): ChatAgentSessionSelectionOwner =
    ChatAgentSessionSelectionOwner(
      gatewayStableId = connectedEndpoint?.stableId ?: prefs.gatewayRegistry.activeStableId.value,
      agentId = agentId,
    )

  fun startNewChat(worktree: Boolean = false): Boolean {
    retirePendingChatSelection()
    return chat.startNewChat(worktree = worktree)
  }

  suspend fun startNewChatAwait(onSelected: () -> Unit): Boolean {
    retirePendingChatSelection()
    return chat.startNewChatAwait(onSelected = onSelected)
  }

  fun toggleMessageSpeech(
    messageId: String,
    text: String,
  ): Unit = messageSpeechController.toggle(messageId = messageId, text = text)

  fun stopMessageSpeech() {
    if (messageSpeechControllerLazy.isInitialized()) messageSpeechController.stop()
  }

  private suspend fun awaitConnectedGateway(attempt: GatewayConnectAttempt): Boolean {
    // Display status can still describe an older live socket while this attempt awaits TLS approval.
    val ready =
      combine(acceptedConnectAttempt, attempt.operatorReady) { current, lease ->
        when {
          current !== attempt -> false
          lease?.isCurrent() == true -> true
          else -> null
        }
      }.first { it != null }
    return ready == true && isCurrentConnectAttempt(attempt.id)
  }

  internal suspend fun sendChatForOwnerAwaitAcceptance(
    owner: ChatComposerOwner,
    message: String,
    thinking: String,
    attachments: List<OutgoingAttachment>,
    idempotencyKey: String,
    mentions: List<ChatHumanMention> = emptyList(),
    canAdmit: () -> Boolean = { true },
    followUpMode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
    replyToId: String? = null,
    onSaved: () -> Unit = {},
  ): Boolean =
    (sideChats.controllerFor(owner) ?: chat).sendMessageAwaitAcceptance(
      message = message,
      thinkingLevel = thinking,
      attachments = attachments,
      expectedOwner = owner,
      idempotencyKey = idempotencyKey,
      mentions = mentions,
      canAdmit = canAdmit,
      followUpMode = followUpMode,
      replyToId = replyToId,
      onSaved = onSaved,
    )

  internal suspend fun openConversationNotificationTarget(
    target: ConversationNotificationTarget,
    isCurrent: () -> Boolean,
  ): GatewayTargetSelection =
    routeConversationNotificationTarget(
      target = target,
      switchGateway = { switchToGateway(it, isCurrent) },
      isCurrent = isCurrent,
    )

  internal suspend fun sendConversationNotificationReply(
    target: ConversationNotificationTarget,
    reply: String,
    idempotencyKey: String,
    isCurrent: () -> Boolean,
  ): Boolean =
    routeConversationNotificationReply(
      target = target,
      reply = reply,
      idempotencyKey = idempotencyKey,
      switchGateway = { switchToGateway(it, isCurrent) },
      isCurrent = isCurrent,
      send = { owner, message, commandId, canAdmit ->
        sendChatForOwnerAwaitAcceptance(
          owner = owner,
          message = message,
          thinking = chat.thinkingLevel.value,
          attachments = emptyList(),
          idempotencyKey = commandId,
          canAdmit = canAdmit,
        )
      },
    )

  internal fun createSelectedAgentProviderAuthController(
    gatewayStableId: String,
    isCurrent: () -> Boolean,
  ): ProviderAuthController? {
    val agentId = selectedChatAgentId ?: gatewayDefaultAgentId.value ?: return null
    return captureProviderAuthController(gatewayStableId, agentId) { isCurrent() && (selectedChatAgentId ?: gatewayDefaultAgentId.value) == agentId }
  }

  internal fun createProviderAuthController(
    gatewayStableId: String?,
    agentId: String,
    isCurrent: () -> Boolean,
  ): ProviderAuthController? {
    if (gatewayAdvertisesMethod(GatewayMethod.ModelsAuthLogin.rawValue) != true) return null
    return captureProviderAuthController(gatewayStableId, agentId, isCurrent)
  }

  private fun captureProviderAuthController(
    gatewayStableId: String?,
    agentId: String,
    isCurrent: () -> Boolean,
  ): ProviderAuthController? {
    val gatewayScope = captureGatewayDataScope() ?: return null
    if (gatewayScope.stableId != gatewayStableId || !isCurrent()) return null
    val lease = operatorSession.captureRequestLease(gatewayScope.stableId) ?: return null
    return ProviderAuthController(scope, lease, agentId, json, isCurrent) {
      if (isCurrent() && lease.isCurrent()) {
        refreshModelCatalogFromGateway()
        if (isCurrent() && lease.isCurrent()) {
          chat.refreshCommands()
          refreshProviderModelsFromGateway()
        }
      }
    }
  }

  private fun resetLegacyMetadataRefresh() =
    synchronized(gatewayDataScopeLock) {
      legacyMetadataRefreshPending = false
      legacyMetadataRefreshJob?.cancel()
      legacyMetadataRefreshJob = null
    }

  private fun refreshLegacyMetadata() {
    synchronized(gatewayDataScopeLock) {
      if (!operatorConnected || mode == NodeRuntimeMode.ScreenshotFixture) return
      legacyMetadataRefreshPending = true
      if (legacyMetadataRefreshJob != null) return
      lateinit var refresh: Job
      refresh =
        scope.launch(start = CoroutineStart.LAZY) {
          try {
            while (true) {
              synchronized(gatewayDataScopeLock) {
                if (!legacyMetadataRefreshPending) return@launch
                legacyMetadataRefreshPending = false
                launch { refreshModelCatalogFromGateway(legacyHint = true) }
                launch { refreshProviderModelsFromGateway(legacyHint = true) }
                if (!chat.refreshCommandsFromLegacyHint()) legacyMetadataRefreshPending = true
              }
              // Stable 2026.9.6 publishes unflagged hints even for read completion. A fixed
              // window bounds that feedback without postponing changes until it goes quiet.
              // Remove this path when supported Gateways all publish semantic change flags.
              delay(LEGACY_METADATA_REFRESH_INTERVAL_MS)
            }
          } finally {
            synchronized(gatewayDataScopeLock) {
              if (legacyMetadataRefreshJob === refresh) legacyMetadataRefreshJob = null
            }
          }
        }
      legacyMetadataRefreshJob = refresh
      refresh.start()
    }
  }

  private fun handleGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    val wearGatewayRoute = if (event == "chat") operatorSession.currentEndpointStableId()?.let(::wearSha256Hex) else null
    if (event == "ui.command" && operatorConnected && _isForeground.value) {
      val payload = parseJsonParamsObject(payloadJson)
      val command = payload?.get("command") as? JsonObject
      val sourceID = command?.get("environmentId").asJsonStringOrNull()?.takeIf { it.isNotBlank() }
      val open = (command?.get("open") as? JsonPrimitive)?.booleanOrNull
      val sessionKey = payload.nonBlankString("sessionKey")
      val agentId = payload.nonBlankString("agentId")
      val page = _gatewayControlPage.value
      if (command.nonBlankString("kind") == "panel" && command.nonBlankString("panel") == "desktop" &&
        open != null && (!open || sourceID != null) && page != null &&
        sessionKey != null && agentId != null && chat.matchesDesktopCommand(sessionKey, agentId)
      ) {
        _desktopCommands.tryEmit(
          DesktopCommandPresentation(
            sourceID = sourceID,
            open = open,
            sessionKey = sessionKey,
            agentId = agentId,
            page = page,
            selectionGeneration = chat.selectionGeneration.value,
          ),
        )
      }
    }
    if (event == "update.available") {
      _gatewayUpdateAvailable.value = parseGatewayUpdateAvailable(payloadJson)
    }
    if (event == "cron") {
      parseJsonParamsObject(payloadJson).nonBlankString("jobId")?.let { id -> _cronJobRevisions.update { it + (id to (it[id] ?: 0) + 1) } }
    }
    if (event == GatewayEvent.VoicewakeChanged.rawValue) {
      applyVoiceWakeWords(payloadJson)
    }
    if (operatorConnected && (event == "config.changed" || event == "chat.metadata.changed")) {
      val change = if (event == "chat.metadata.changed") parseJsonParamsObject(payloadJson) else null
      val changedAgentId = change.nonBlankString("agentId")
      val affectsSelectedAgent = changedAgentId == null || selectedChatAgentId == null || changedAgentId.equals(selectedChatAgentId, ignoreCase = true)
      val legacyHint =
        event == "chat.metadata.changed" &&
          change?.keys.orEmpty().none {
            it == "modelCatalogChanged" || it == "modelCatalogStatusChanged" ||
              it == "authChanged" || it == "commandsChanged" || it == "modelSelectionChanged"
          }
      if (legacyHint) {
        // Filter before coalescing: another agent's hint cannot replace a relevant one.
        if (affectsSelectedAgent) refreshLegacyMetadata()
        return
      }
      // Usage publications do not change catalogs; retain auth and selection invalidation.
      if (
        change.boolean("modelSelectionChanged") ||
        (affectsSelectedAgent && (change?.get("modelCatalogChanged") != JsonPrimitive(false) || change.boolean("authChanged")))
      ) {
        refreshModelCatalog()
        refreshProviderModels()
      } else if (affectsSelectedAgent && change.boolean("modelCatalogStatusChanged")) {
        launchGatewayRefresh { refreshModelCatalogFromGateway(statusOnly = true) }
        launchGatewayRefresh { refreshProviderModelsFromGateway(statusOnly = true) }
      }
    }
    if (event == "config.changed" || event == GatewayEvent.UsersPrefsChanged.rawValue) {
      // Config changes invalidate the snapshot; profile changes are targeted by
      // the gateway to connections bound to our own profile.
      scope.launch { refreshBrandingFromGateway() }
    }
    if (event == "config.changed") {
      // Drop the cached Talk route before any in-flight catalog read can republish it.
      talkSetupRefreshGuard.invalidate()
      _talkSetupReadiness.value = GatewayTalkSetupReadiness.unverified()
      if (operatorConnected) refreshTalkSetupReadiness()
    }
    if (event == "sessions.catalog.host") {
      val owner = sessionCatalogProgressOwner.get()
      val progress =
        payloadJson
          ?.takeIf(String::isNotBlank)
          ?.let { payload -> runCatching { parseSessionCatalogHostProgress(payload, json) }.getOrNull() }
      if (
        owner != null &&
        progress != null &&
        progress.progressId == owner.progressId &&
        (owner.agentId == null || progress.agentId == owner.agentId)
      ) {
        captureGatewayDataScope()?.let { gatewayScope ->
          publishGatewayData(gatewayScope) {
            val current = _sessionCatalogState.value
            // A newer agent refresh can take ownership while this event waits for the data lock.
            if (sessionCatalogProgressOwner.get() !== owner || current.agentId != owner.agentId) return@publishGatewayData
            _sessionCatalogState.value =
              current.copy(
                catalogs =
                  mergeSessionCatalogHostProgress(
                    current = current.catalogs,
                    progress = progress,
                    preserveExpandedHostIds = current.loadedPageDepthsByHost.keys,
                  ),
              )
          }
        }
      }
    }
    handleExecApprovalGatewayEvent(event = event, payloadJson = payloadJson)
    micCapture.handleGatewayEvent(event, payloadJson)
    liveCameraSession?.handleGatewayEvent(event, payloadJson)
    talkMode.handleGatewayEvent(event, payloadJson)
    if (event == "config.changed" && voiceReplySpeakerLazy.isInitialized()) {
      voiceReplySpeaker.handleGatewayEvent(event, payloadJson)
    }
    if (wearRealtimeTalkControllerLazy.isInitialized()) {
      wearRealtimeTalkController.handleGatewayEvent(event, payloadJson)
    }
    chat.handleGatewayEvent(event, payloadJson)
    payloadJson?.let {
      chatPeople.handleEvent(event, it)
      chatPullRequests.handleEvent(event, it)
    }
    sideChats.current.value
      ?.controller
      ?.handleGatewayEvent(event, payloadJson)
    if (event == "chat" && !payloadJson.isNullOrBlank()) {
      runCatching { json.parseToJsonElement(payloadJson) }
        .getOrNull()
        ?.let { wearProxyBridge()?.publishChat(it, gatewayRoute = wearGatewayRoute) }
    }
  }

  private fun handleNodeGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    if (event != GatewayEvent.VoicewakeChanged.rawValue) return
    val endpointStableId = nodeSession.currentEndpointStableId() ?: return
    applyNodeVoiceWakeWords(endpointStableId, payloadJson) {
      nodeSession.currentEndpointStableId() == endpointStableId
    }
  }

  internal fun applyNodeVoiceWakeWords(
    endpointStableId: String,
    payloadJson: String?,
    isCurrentConnection: () -> Boolean,
  ) {
    val gatewayScope = captureGatewayDataScope()?.takeIf { it.stableId == endpointStableId } ?: return
    val words = parseVoiceWakeWords(payloadJson) ?: return
    val applied =
      withCurrentGatewayData(gatewayScope) {
        isCurrentConnection() && applyAuthoritativeVoiceWakeWords(words, gatewayStableId = gatewayScope.stableId)
      }
    if (applied) resumeVoiceWakeAfterGatewayWords(gatewayScope)
  }

  private suspend fun refreshWakeWordsFromGateway() {
    val gatewayScope = captureGatewayDataScope() ?: return
    val requestRevision = currentVoiceWakeWordsRevision()
    try {
      val words = parseVoiceWakeWords(requestGatewayData(gatewayScope, GatewayMethod.VoicewakeGet.rawValue, "{}")) ?: return
      val applied =
        withCurrentGatewayData(gatewayScope) {
          applyAuthoritativeVoiceWakeWords(
            words = words,
            gatewayStableId = gatewayScope.stableId,
            expectedRevision = requestRevision,
          )
        }
      if (applied) resumeVoiceWakeAfterGatewayWords(gatewayScope)
    } catch (_: CancellationException) {
      // A replacement Gateway owns the next refresh.
    } catch (err: Throwable) {
      Log.d("OpenClawRuntime", "voicewake.get failed: ${err.message ?: err::class.java.simpleName}")
    }
  }

  private fun applyVoiceWakeWords(payloadJson: String?) {
    val gatewayScope = captureGatewayDataScope() ?: return
    val words = parseVoiceWakeWords(payloadJson) ?: return
    val applied =
      withCurrentGatewayData(gatewayScope) {
        applyAuthoritativeVoiceWakeWords(words, gatewayStableId = gatewayScope.stableId)
      }
    if (applied) resumeVoiceWakeAfterGatewayWords(gatewayScope)
  }

  private fun currentVoiceWakeWordsRevision(): Long = synchronized(voiceWakeWordsLock) { voiceWakeWordsRevision }

  private fun applyAuthoritativeVoiceWakeWords(
    words: List<String>,
    gatewayStableId: String,
    expectedRevision: Long? = null,
  ): Boolean =
    synchronized(voiceWakeWordsLock) {
      if (expectedRevision != null && expectedRevision != voiceWakeWordsRevision) return@synchronized false
      voiceWakeWordsRevision += 1
      voiceWakeWordsGatewayStableId = gatewayStableId
      prefs.setVoiceWakeWords(words)
      voiceWakeManager.updateTriggerWords(words)
      true
    }

  private fun invalidateVoiceWakeWordsForGateway() {
    synchronized(voiceWakeWordsLock) {
      voiceWakeWordsRevision += 1
      voiceWakeWordsGatewayStableId = null
      prefs.setVoiceWakeWords(VoiceWakePreferences.defaultTriggerWords)
      voiceWakeManager.updateTriggerWords(VoiceWakePreferences.defaultTriggerWords)
    }
    voiceWakeManager.setSuppressed(VoiceWakeSuppressionReason.GatewaySync, true)
    refreshVoiceWakeCapabilitySurfaceIfChanged()
  }

  private fun resumeVoiceWakeAfterGatewayWords(gatewayScope: GatewayDataScope) {
    if (!isGatewayDataScopeCurrent(gatewayScope) || !isVoiceWakeWordsReadyFor(gatewayScope.stableId)) return
    voiceWakeManager.setSuppressed(VoiceWakeSuppressionReason.GatewaySync, false)
    refreshVoiceWakeCapabilitySurfaceIfChanged()
  }

  private fun isVoiceWakeWordsReadyForCurrentGateway(): Boolean = connectedEndpoint?.stableId?.let(::isVoiceWakeWordsReadyFor) == true

  private fun isVoiceWakeWordsReadyFor(gatewayStableId: String): Boolean = synchronized(voiceWakeWordsLock) { voiceWakeWordsGatewayStableId == gatewayStableId }

  private fun parseVoiceWakeWords(payloadJson: String?): List<String>? =
    runCatching {
      payloadJson
        ?.let(json::parseToJsonElement)
        ?.asObjectOrNull()
        ?.get("triggers")
        ?.let { it as? JsonArray }
        ?.mapNotNull { it.asStringOrNull() }
        ?.let(VoiceWakePreferences::sanitizeTriggerWords)
    }.getOrNull()

  private suspend fun sendVoiceWakeCommand(match: VoiceWakeMatch): Boolean =
    coroutineScope {
      launch(Dispatchers.Main) {
        Toast.makeText(appContext, nativeString("Voice command heard"), Toast.LENGTH_SHORT).show()
        if (prefs.talkChimeEnabled(TalkChime.Listening).value) {
          try {
            TalkChimePlayer(appContext).play(TalkChime.Listening, communication = false)
          } catch (err: CancellationException) {
            throw err
          } catch (err: Exception) {
            Log.w("OpenClawRuntime", "Voice wake chime failed", err)
          }
        }
      }
      val gatewayScope = captureGatewayDataScope() ?: return@coroutineScope false
      if (!isVoiceWakeWordsReadyFor(gatewayScope.stableId) || !nodeConnected.value) return@coroutineScope false
      val selection = chatSelectionSeq.get()
      val sessionKey = resolveMainSessionKey()
      val payload =
        buildJsonObject {
          put("eventId", JsonPrimitive(UUID.randomUUID().toString()))
          put("text", JsonPrimitive(match.command))
          put("sessionKey", JsonPrimitive(sessionKey))
        }
      val sent =
        nodeSession.sendNodeEventForEndpoint(
          expectedEndpointStableId = gatewayScope.stableId,
          event = "voice.transcript",
          payloadJson = payload.toString(),
        )
      if (sent) {
        publishGatewayData(gatewayScope) {
          if (chatSelectionSeq.get() == selection) pendingVoiceWakeChat.value = sessionKey
        }
      }
      sent
    }

  internal fun openVoiceWakeChat(): Boolean =
    synchronized(gatewayDataScopeLock) {
      val sessionKey = pendingVoiceWakeChat.value ?: return@synchronized false
      applyChatSessionSelection(sessionKey, null)
      true
    }

  private fun handleExecApprovalGatewayEvent(
    event: String,
    payloadJson: String?,
  ) {
    val kind = GatewayApprovalKind.entries.firstOrNull { event.startsWith("${it.eventPrefix}.approval.") } ?: return
    when (event) {
      "exec.approval.requested", "plugin.approval.requested", "openclaw.approval.requested" -> {
        if (kind != GatewayApprovalKind.Exec && captureGatewayMethods().approvalRpcFamily != GatewayApprovalRpcFamily.Canonical) return
        val approvalId = parseExecApprovalEventId(payloadJson)
        val discovered = payloadJson?.let { runCatching { parseGatewayExecApprovalListEntry(json.parseToJsonElement(it), kind) }.getOrNull() }
        approvalId?.let { id ->
          resolvedExecApprovalIds.remove(id)
          synchronized(execApprovalsStateLock) {
            mutableExecApprovalInbox.update { inbox ->
              if (inbox.notice?.approvalId == id) inbox.copy(notice = null) else inbox
            }
          }
        }
        scope.launch {
          if (approvalId == null) {
            refreshExecApprovalsFromGateway()
          } else {
            refreshExecApprovalFromGateway(approvalId, discovered)
          }
        }
      }

      "exec.approval.resolved", "plugin.approval.resolved", "openclaw.approval.resolved" -> {
        val approvalId = parseExecApprovalEventId(payloadJson) ?: return
        val methodsSnapshot = captureGatewayMethods()
        when (methodsSnapshot.approvalRpcFamily) {
          GatewayApprovalRpcFamily.Canonical -> {
            // Resolve events can race the local request or come from another surface.
            // Canonical readback preserves the durable winner across that race.
            scope.launch { refreshExecApprovalFromGateway(approvalId) }
          }

          GatewayApprovalRpcFamily.Legacy,
          GatewayApprovalRpcFamily.Unavailable,
          -> {
            val terminal = parseGatewayExecApprovalResolvedEventTerminal(payloadJson ?: return, json)
            synchronized(execApprovalsStateLock) {
              val notice =
                terminal
                  ?.takeIf { mutableExecApprovalInbox.value.approvals.any { it.id == approvalId } }
                  ?.let(::gatewayExecApprovalRemoteTerminalNotice)
              // Noncanonical peers cannot prove terminal state by readback. The
              // authenticated event is the fail-closed tombstone for this exact ID.
              markExecApprovalResolved(approvalId, notice)
            }
          }
        }
      }
    }
  }

  private fun parseExecApprovalEventId(payloadJson: String?): String? =
    try {
      payloadJson
        ?.let { json.parseToJsonElement(it).asObjectOrNull() }
        ?.get("id")
        .asJsonStringOrNull()
        ?.takeIf(::isWellFormedGatewayApprovalId)
    } catch (_: Throwable) {
      null
    }

  private fun parseGatewayUpdateAvailable(payloadJson: String?): GatewayUpdateAvailableSummary? =
    try {
      val root = payloadJson?.let { json.parseToJsonElement(it).asObjectOrNull() }
      parseGatewayUpdateAvailableSummary(root?.get("updateAvailable").asObjectOrNull())
    } catch (_: Throwable) {
      null
    }

  private fun parseTalkSessionId(response: String): String {
    val root = json.parseToJsonElement(response).asObjectOrNull()
    val sessionId =
      root?.get("transcriptionSessionId").asStringOrNull()
        ?: root?.get("sessionId").asStringOrNull()
    check(!sessionId.isNullOrBlank()) { "talk.session.create returned no session id" }
    return sessionId
  }

  private fun captureGatewayDataScope(): GatewayDataScope? =
    synchronized(gatewayDataScopeLock) {
      connectedEndpoint?.stableId?.let { GatewayDataScope(it, gatewayDataGeneration) }
    }

  private fun captureGatewayConnectionLease(): GatewayConnectionLease? =
    captureGatewayDataScope()?.let { gatewayScope ->
      object : GatewayConnectionLease {
        override suspend fun request(
          method: String,
          params: String,
          timeoutMs: Long,
        ): String = requestGatewayData(gatewayScope, method, params, timeoutMs)

        override fun publish(update: () -> Unit): Boolean = publishGatewayData(gatewayScope, update)
      }
    }

  private suspend fun requestGatewayData(
    gatewayScope: GatewayDataScope,
    method: String,
    paramsJson: String?,
    timeoutMs: Long = 15_000,
  ): String {
    val response =
      (if (mode == NodeRuntimeMode.ScreenshotFixture) screenshotRequester(method, paramsJson) else null)
        ?: operatorSession.requestForEndpoint(gatewayScope.stableId, method, paramsJson, timeoutMs)
    if (!isGatewayDataScopeCurrent(gatewayScope)) throw CancellationException("gateway scope changed")
    return response
  }

  private suspend fun requestGatewayObject(
    gatewayScope: GatewayDataScope,
    method: String,
    paramsJson: String?,
    timeoutMs: Long = 15_000,
  ): JsonObject? = json.parseToJsonElement(requestGatewayData(gatewayScope, method, paramsJson, timeoutMs)).asObjectOrNull()

  private suspend fun requestGatewayApprovalData(
    gatewayScope: GatewayDataScope,
    methodsSnapshot: GatewayMethodsSnapshot,
    method: String,
    paramsJson: String?,
    preserveWriteFailureAcrossEpoch: Boolean = false,
  ): String {
    if (!isGatewayMethodsSnapshotCurrent(methodsSnapshot)) {
      if (preserveWriteFailureAcrossEpoch) {
        throw GatewayRequestNotEnqueued("gateway connection changed before request")
      }
      throw CancellationException("gateway connection changed")
    }
    return try {
      val response = requestGatewayData(gatewayScope, method, paramsJson)
      if (!isGatewayMethodsSnapshotCurrent(methodsSnapshot)) {
        throw CancellationException("gateway connection changed")
      }
      response
    } catch (err: Throwable) {
      if (!isGatewayMethodsSnapshotCurrent(methodsSnapshot)) {
        // A registered write owner makes definitive and ambiguous failures safe
        // to classify after a same-endpoint reconnect; successes still read back.
        if (
          preserveWriteFailureAcrossEpoch &&
          (err is GatewayRequestDefinitiveFailure || err is GatewayRequestOutcomeUnknown)
        ) {
          throw err
        }
        throw CancellationException("gateway connection changed")
      }
      throw err
    }
  }

  private fun isGatewayDataScopeCurrent(gatewayScope: GatewayDataScope): Boolean = withCurrentGatewayData(gatewayScope) { true }

  private inline fun publishGatewayData(
    gatewayScope: GatewayDataScope,
    publish: () -> Unit,
  ): Boolean =
    withCurrentGatewayData(gatewayScope) {
      publish()
      true
    }

  private inline fun withCurrentGatewayData(
    gatewayScope: GatewayDataScope,
    action: () -> Boolean,
  ): Boolean =
    synchronized(gatewayDataScopeLock) {
      if (gatewayScope.generation != gatewayDataGeneration || connectedEndpoint?.stableId != gatewayScope.stableId) {
        return@synchronized false
      }
      action()
    }

  private suspend fun <T> refreshGatewaySummary(
    summary: GatewaySummaryOwner<T>,
    failureText: NativeText,
    fetch: suspend (GatewayDataScope) -> T,
  ): T? {
    val gatewayScope = summary.beginRefresh() ?: return null
    summary.publish(gatewayScope) { it.copy(refreshing = true, errorText = null) }
    if (!operatorConnected) {
      summary.publish(gatewayScope) { summary.initialState }
      return null
    }
    return try {
      val nextSummary = fetch(gatewayScope)
      summary.publish(gatewayScope) { it.copy(summary = nextSummary) }
      // Install readback can outlive its UI refresh ownership, but not its gateway.
      nextSummary.takeIf { isGatewayDataScopeCurrent(gatewayScope) }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      summary.publish(gatewayScope) { it.copy(errorText = failureText) }
      null
    } finally {
      summary.publish(gatewayScope) { it.copy(refreshing = false) }
    }
  }

  private suspend fun refreshSessionCatalogFromGateway(agentId: String?) {
    val normalizedAgentId = agentId?.trim()?.takeIf(String::isNotEmpty)
    val requestSeq: Long
    val gatewayScope: GatewayDataScope
    val progressOwner: SessionCatalogProgressOwner
    val previousCatalogs: List<SessionCatalog>
    val previousPageDepths: Map<String, Int>
    // A skipped same-agent refresh must not retire the request already admitted under this lock.
    synchronized(gatewayDataScopeLock) {
      if (!sessionCatalogAvailable.value) {
        sessionCatalogRefreshSeq.incrementAndGet()
        sessionCatalogProgressOwner.set(null)
        _sessionCatalogState.value = SessionCatalogState(agentId = normalizedAgentId)
        return
      }
      val current = _sessionCatalogState.value
      if (current.loading && current.agentId == normalizedAgentId) return
      requestSeq = sessionCatalogRefreshSeq.incrementAndGet()
      val currentScope = captureGatewayDataScope()
      if (currentScope == null || !operatorConnected) {
        sessionCatalogProgressOwner.set(null)
        _sessionCatalogState.value =
          SessionCatalogState(
            agentId = normalizedAgentId,
            errorText = nativeString("Connect the gateway to load session catalogs."),
          )
        return
      }
      gatewayScope = currentScope
      val sameAgent = current.agentId == normalizedAgentId
      previousCatalogs = if (sameAgent) current.catalogs else emptyList()
      previousPageDepths = if (sameAgent) current.loadedPageDepthsByHost else emptyMap()
      progressOwner =
        SessionCatalogProgressOwner(
          progressId = UUID.randomUUID().toString(),
          agentId = normalizedAgentId,
        )
      sessionCatalogProgressOwner.set(progressOwner)
      _sessionCatalogState.value =
        current.copy(
          loading = true,
          catalogs = previousCatalogs,
          loadedPageDepthsByHost = previousPageDepths,
          errorText = null,
          agentId = normalizedAgentId,
          loadingMoreCatalogIds = emptySet(),
        )
    }
    try {
      val response =
        requestGatewayData(
          gatewayScope,
          "sessions.catalog.list",
          sessionCatalogListParams(normalizedAgentId, progressOwner.progressId),
        )
      val firstPageCatalogs = parseSessionCatalogs(response, normalizedAgentId, json)
      val freshCatalogs =
        refetchLoadedSessionCatalogPages(
          firstPages = firstPageCatalogs,
          previous = previousCatalogs,
          loadedPageDepthsByHost = previousPageDepths,
          isCurrent = { sessionCatalogRefreshSeq.get() == requestSeq },
        ) { catalogId, hostId, cursor ->
          val pageResponse =
            requestGatewayData(
              gatewayScope,
              "sessions.catalog.list",
              sessionCatalogPageParams(
                normalizedAgentId,
                catalogId,
                mapOf(hostId to cursor),
              ),
            )
          parseSessionCatalogs(pageResponse, normalizedAgentId, json)
            .firstOrNull { it.id == catalogId }
            ?.hosts
            ?.firstOrNull { it.hostId == hostId }
        }
      publishGatewayData(gatewayScope) {
        if (sessionCatalogRefreshSeq.get() == requestSeq) {
          sessionCatalogProgressOwner.compareAndSet(progressOwner, null)
          val currentState = _sessionCatalogState.value
          _sessionCatalogState.value =
            currentState.copy(
              loading = false,
              catalogs = freshCatalogs,
              loadedPageDepthsByHost = retainSessionCatalogPageDepths(previousPageDepths, freshCatalogs),
              errorText = null,
              agentId = normalizedAgentId,
              loadingMoreCatalogIds = emptySet(),
            )
        }
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      publishGatewayData(gatewayScope) {
        if (sessionCatalogRefreshSeq.get() == requestSeq) {
          sessionCatalogProgressOwner.compareAndSet(progressOwner, null)
          _sessionCatalogState.value =
            _sessionCatalogState.value.copy(
              loading = false,
              errorText = nativeString("Could not load session catalogs."),
              loadingMoreCatalogIds = emptySet(),
            )
        }
      }
    } finally {
      synchronized(gatewayDataScopeLock) {
        sessionCatalogProgressOwner.compareAndSet(progressOwner, null)
      }
    }
  }

  private suspend fun loadMoreSessionCatalogFromGateway(catalogId: String) {
    sessionCatalogListMutex.withLock {
      val normalizedCatalogId = catalogId.trim()
      if (normalizedCatalogId.isEmpty()) return
      val current: SessionCatalogState
      val cursors: Map<String, String>
      val requestSeq: Long
      val gatewayScope: GatewayDataScope
      // Cursors and their loading marker belong to the same refresh, including across agent changes.
      synchronized(gatewayDataScopeLock) {
        current = _sessionCatalogState.value
        if (current.loading || normalizedCatalogId in current.loadingMoreCatalogIds) return
        val catalog = current.catalogs.firstOrNull { it.id == normalizedCatalogId } ?: return
        cursors =
          catalog.hosts
            .mapNotNull { host ->
              host.nextCursor?.takeIf(String::isNotEmpty)?.let { host.hostId to it }
            }.toMap()
        if (cursors.isEmpty()) return
        requestSeq = sessionCatalogRefreshSeq.get()
        gatewayScope = captureGatewayDataScope() ?: return
        _sessionCatalogState.value =
          current.copy(
            loadingMoreCatalogIds = current.loadingMoreCatalogIds + normalizedCatalogId,
            errorText = null,
          )
      }
      try {
        val response =
          requestGatewayData(
            gatewayScope,
            "sessions.catalog.list",
            sessionCatalogPageParams(current.agentId, normalizedCatalogId, cursors),
          )
        val page = parseSessionCatalogs(response, current.agentId, json).firstOrNull { it.id == normalizedCatalogId }
        publishGatewayData(gatewayScope) {
          if (sessionCatalogRefreshSeq.get() == requestSeq) {
            val latest = _sessionCatalogState.value
            val pageMerge =
              page?.let { nextPage ->
                latest.catalogs
                  .firstOrNull { it.id == normalizedCatalogId }
                  ?.let { mergeSessionCatalogPage(it, nextPage, cursors) }
              }
            _sessionCatalogState.value =
              latest.copy(
                catalogs =
                  if (pageMerge == null) {
                    latest.catalogs
                  } else {
                    latest.catalogs.map { existing ->
                      if (existing.id == normalizedCatalogId) pageMerge.catalog else existing
                    }
                  },
                loadedPageDepthsByHost =
                  pageMerge?.let {
                    incrementSessionCatalogPageDepths(
                      latest.loadedPageDepthsByHost,
                      normalizedCatalogId,
                      it.advancedHostIds,
                    )
                  } ?: latest.loadedPageDepthsByHost,
                loadingMoreCatalogIds = latest.loadingMoreCatalogIds - normalizedCatalogId,
              )
          }
        }
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        publishGatewayData(gatewayScope) {
          if (sessionCatalogRefreshSeq.get() == requestSeq) {
            val latest = _sessionCatalogState.value
            _sessionCatalogState.value =
              latest.copy(
                loadingMoreCatalogIds = latest.loadingMoreCatalogIds - normalizedCatalogId,
                errorText = nativeString("Could not load more sessions."),
              )
          }
        }
      }
    }
  }

  private suspend fun continueSessionCatalogEntryFromGateway(entry: SessionCatalogEntry): Boolean {
    val requestSeq: Long
    val selectionSeq: Long
    val gatewayScope: GatewayDataScope
    synchronized(gatewayDataScopeLock) {
      selectionSeq = retirePendingChatSelection()
      requestSeq = sessionCatalogContinueSeq.incrementAndGet()
      val currentScope = captureGatewayDataScope()
      if (currentScope == null || !operatorConnected) {
        _sessionCatalogState.value =
          _sessionCatalogState.value.copy(errorText = nativeString("Connect the gateway to open this session."))
        return false
      }
      gatewayScope = currentScope
      _sessionCatalogState.value =
        _sessionCatalogState.value.copy(
          continuingEntryId = entry.locatorId,
          errorText = null,
        )
    }
    try {
      val response =
        requestGatewayData(
          gatewayScope,
          "sessions.catalog.continue",
          sessionCatalogContinueParams(entry),
        )
      val sessionKey = parseSessionCatalogContinueResult(response, json)
      return withCurrentGatewayData(gatewayScope) {
        if (sessionCatalogContinueSeq.get() != requestSeq) return@withCurrentGatewayData false
        if (!chatSelectionSeq.compareAndSet(selectionSeq, selectionSeq + 1)) return@withCurrentGatewayData false
        stopMessageSpeech()
        chat.switchSession(sessionKey, entry.agentId)
        true
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      publishGatewayData(gatewayScope) {
        if (sessionCatalogContinueSeq.get() == requestSeq) {
          _sessionCatalogState.value =
            _sessionCatalogState.value.copy(
              errorText = nativeString("Could not open this session."),
            )
        }
      }
      return false
    } finally {
      // The Activity's ViewModel can be cleared while this process runtime stays connected.
      publishGatewayData(gatewayScope) {
        if (sessionCatalogContinueSeq.get() == requestSeq) {
          _sessionCatalogState.value = _sessionCatalogState.value.copy(continuingEntryId = null)
        }
      }
    }
  }

  private fun retirePendingChatSelection(): Long =
    synchronized(gatewayDataScopeLock) {
      // Every explicit destination, including New, supersedes pending lookup or Continue work.
      pendingVoiceWakeChat.value = null
      pendingReopenedChat = null
      val selectionSequence = chatSelectionSeq.incrementAndGet()
      if (_sessionCatalogState.value.continuingEntryId != null) {
        sessionCatalogContinueSeq.incrementAndGet()
        _sessionCatalogState.value = _sessionCatalogState.value.copy(continuingEntryId = null)
      }
      stopMessageSpeech()
      selectionSequence
    }

  /** Publishes approval state only while the response's operator socket still owns the method catalog. */
  private inline fun publishGatewayApprovalData(
    gatewayScope: GatewayDataScope,
    methodsSnapshot: GatewayMethodsSnapshot,
    publish: () -> Unit,
  ): Boolean =
    publishGatewayData(gatewayScope) {
      // Lock order stays gateway data -> method catalog -> approval state. The
      // explicit disconnect path already takes the first two in this order.
      synchronized(gatewayMethodsLock) {
        if (methodsSnapshot.epoch != gatewayMethodsEpoch.value) return false
        publish()
      }
    }

  private inline fun LatestGatewayRefreshGuard.publishGatewayRefresh(
    gatewayScope: GatewayDataScope,
    refreshGeneration: Long,
    crossinline publish: () -> Unit,
  ): Boolean =
    withCurrentGatewayData(gatewayScope) {
      publishIfCurrent(refreshGeneration) { publish() }
    }

  private fun publishAppearancePreferences(
    gatewayScope: GatewayDataScope,
    lease: GatewaySession.RequestLease,
    refreshGeneration: Long? = null,
    publish: () -> Unit,
  ): Boolean {
    var published = false
    // Match GatewaySession's physical -> caller lock order. A profile belongs to
    // this authenticated socket, even when the endpoint survives a reconnect.
    lease.commitIfCurrent {
      publishGatewayData(gatewayScope) {
        published =
          if (refreshGeneration == null) {
            publish()
            true
          } else {
            appearancePreferenceRefreshGuard.publishIfCurrent(refreshGeneration, publish)
          }
      }
    }
    return published
  }

  private suspend fun requestAppearancePreference(
    gatewayScope: GatewayDataScope,
    lease: GatewaySession.RequestLease,
    method: String,
    paramsJson: String,
    preferenceScope: AppearancePreferenceScope? = null,
  ): String {
    val response =
      lease.request(method, paramsJson) { enqueue ->
        val enqueued =
          publishGatewayData(gatewayScope) {
            if (preferenceScope != null && appearancePreferenceScopeOwner?.scope != preferenceScope) {
              throw GatewayRequestNotEnqueued("appearance profile changed")
            }
            enqueue()
          }
        if (!enqueued) {
          throw GatewayRequestNotEnqueued("appearance gateway changed")
        }
      }
    if (!lease.isCurrent() || !isGatewayDataScopeCurrent(gatewayScope)) {
      throw CancellationException("appearance connection changed")
    }
    return response
  }

  private fun clearAppearancePreferenceOwner(gatewayStableId: String) {
    synchronized(gatewayDataScopeLock) {
      if (appearancePreferenceScopeOwner?.scope?.gatewayStableId == gatewayStableId) {
        appearancePreferenceScopeOwner = null
      }
    }
  }

  private suspend fun refreshBrandingFromGateway() {
    val gatewayScope = captureGatewayDataScope() ?: return
    val lease = operatorSession.captureRequestLease(gatewayScope.stableId) ?: return
    val refreshGeneration = appearancePreferenceRefreshGuard.begin()
    try {
      val revisionSnapshot = appearancePreferenceKeys.associateWith(prefs::appearancePreferenceRevision)
      // A pin writer need not be able to read Gateway configuration. Use the ordinary
      // preference read as the sole profile verdict, including on subsequent refreshes.
      val pinProfileRead = pinGrantIfProfileVerified?.let { fetchProfileAppearancePreferences(gatewayScope, lease, refreshGeneration) }
      val res = requestAppearancePreference(gatewayScope, lease, "config.get", "{}")
      val root = json.parseToJsonElement(res).asObjectOrNull()
      val config = root?.get("config").asObjectOrNull()
      publishAppearancePreferences(gatewayScope, lease, refreshGeneration) {
        // A profile lookup failure does not invalidate the configured Gateway fallback.
        prefs.setGatewayAccentArgb(gatewayScope.stableId, resolveGatewayAccentArgb(config))
        chatSettings.adopt(config)
        _gatewayAllowsEmbedScripts.value = resolveGatewayAllowsEmbedScripts(config, adminView = operatorScopesAllowAdmin(_operatorScopes.value))
        _gatewayMediaBasePath.value =
          connectedEndpoint?.let { endpoint ->
            resolveGatewayMediaBasePath(config, gatewayControlPageBaseUrl(endpoint))
          }
      }
      scope.launch { chatSettings.shareOwed() }
      val profileRead = pinProfileRead ?: fetchProfileAppearancePreferences(gatewayScope, lease, refreshGeneration)
      if (profileRead is GatewayAppearancePreferencesRead.Unavailable) return
      val profile =
        (profileRead as? GatewayAppearancePreferencesRead.Available)
          ?.preferences
      val noDurableIdentity = profileRead is GatewayAppearancePreferencesRead.NoDurableIdentity
      val deviceLocal = noDurableIdentity || !operatorScopesAllowWrite(_operatorScopes.value)
      val preferenceScope =
        profile
          ?.profileId
          ?.let { profileId -> AppearancePreferenceScope(gatewayScope.stableId, profileId) }
      val ownerScope = preferenceScope ?: AppearancePreferenceScope(gatewayScope.stableId, profileId = null)
      var pendingAtRefreshStart = emptyMap<String, String?>()
      var protectedPendingKeysAtRefreshStart = emptySet<String>()
      val pendingScopePrepared =
        publishAppearancePreferences(gatewayScope, lease, refreshGeneration) {
          if (preferenceScope != null || deviceLocal) {
            appearancePreferenceScopeOwner =
              GatewayAppearanceScopeOwner(ownerScope, gatewayScope.generation, lease, deviceLocal)
          }
          if (noDurableIdentity) {
            protectedPendingKeysAtRefreshStart =
              prefs.pendingAppearancePreferenceKeysForGateway(gatewayScope.stableId)
          } else {
            pendingAtRefreshStart =
              preferenceScope?.let(prefs::pendingAppearancePreferenceEntries).orEmpty()
            protectedPendingKeysAtRefreshStart = pendingAtRefreshStart.keys
          }
        }
      if (!pendingScopePrepared) {
        return
      }
      pendingAtRefreshStart.forEach { (key, value) ->
        if (preferenceScope != null) {
          writePendingProfileAppearancePreference(
            gatewayScope = gatewayScope,
            lease = lease,
            preferenceScope = preferenceScope,
            key = key,
            value = value,
          )
        }
      }
      val gatewayFallbackThemeFamily = resolveGatewayThemeFamily(config)
      val gatewayFallbackThemeMode = resolveGatewayThemeMode(config)
      publishAppearancePreferences(gatewayScope, lease, refreshGeneration) {
        val pendingKeys =
          preferenceScope?.let(prefs::pendingAppearancePreferenceEntries).orEmpty().keys
        val isFresh: (String) -> Boolean = { key ->
          key !in protectedPendingKeysAtRefreshStart &&
            key !in pendingKeys &&
            prefs.appearancePreferenceRevision(key) == revisionSnapshot[key]
        }
        if (isFresh("ui.theme")) {
          prefs.applyAppearanceThemeFamilyFromGateway(
            family = profile?.family ?: gatewayFallbackThemeFamily,
            expectedRevision = revisionSnapshot.getValue("ui.theme"),
          )
        }
        if (isFresh("ui.themeMode")) {
          prefs.applyAppearanceThemeModeFromGateway(
            mode = profile?.mode ?: gatewayFallbackThemeMode,
            expectedRevision = revisionSnapshot.getValue("ui.themeMode"),
          )
        }
        if (isFresh("ui.accent")) {
          prefs.applyAppearanceAccentArgbFromGateway(
            argb = profile?.accentArgb,
            expectedRevision = revisionSnapshot.getValue("ui.accent"),
          )
        }
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Throwable) {
      // ignore
    }
  }

  /**
   * Reads profile-storable appearance values from users.prefs. Missing fields
   * resolve through the gateway's ui.prefs values at the publish boundary.
   */
  private suspend fun fetchProfileAppearancePreferences(
    gatewayScope: GatewayDataScope,
    lease: GatewaySession.RequestLease,
    refreshGeneration: Long,
  ): GatewayAppearancePreferencesRead {
    val method = GatewayMethod.UsersPrefsGet.rawValue
    if (gatewayAdvertisesMethod(method) == false) return GatewayAppearancePreferencesRead.Unsupported

    val pinGrant = pinGrantIfProfileVerified
    var verifiedPins: PersonalSessionPinAccess.Verified? = null
    return try {
      val requestedKeys = if (pinGrant == null) appearancePreferenceKeys else appearancePreferenceKeys + "ui.railShortcuts"
      val keys = JsonArray(requestedKeys.map(::JsonPrimitive))
      val res =
        requestAppearancePreference(
          gatewayScope,
          lease,
          method,
          buildJsonObject { put("keys", keys) }.toString(),
        )
      val root = json.parseToJsonElement(res).asObjectOrNull()
      when ((root?.get("status") as? JsonPrimitive)?.contentOrNull) {
        "ok" -> {
          val entries = root.get("entries").asObjectOrNull() ?: return GatewayAppearancePreferencesRead.Unavailable
          if (pinGrant != null) {
            val saved = entries["ui.railShortcuts"]
            if (saved == null || saved is JsonArray) {
              val keys =
                saved.orEmpty().mapNotNullTo(mutableSetOf()) { item ->
                  item
                    .asStringOrNull()
                    ?.takeIf { it.startsWith("session:") }
                    ?.substringAfter(':')
                    ?.trim()
                    ?.takeIf(String::isNotEmpty)
                }
              verifiedPins = pinGrant.copy(savedKeys = keys)
            }
          }
          val profileId = refreshCurrentProfileId(gatewayScope, lease)
          // Writable values without an authenticated owner must not replace a
          // previous profile's appearance while its offline edits remain queued.
          if (profileId == null && operatorScopesAllowWrite(_operatorScopes.value)) {
            return GatewayAppearancePreferencesRead.Unavailable
          }
          val familyRaw = entries["ui.theme"].asStringOrNull()
          val modeRaw = entries["ui.themeMode"].asStringOrNull()
          GatewayAppearancePreferencesRead.Available(
            GatewayAppearancePreferences(
              profileId = profileId,
              family = AppearanceThemeFamily.entries.firstOrNull { it.rawValue == familyRaw },
              mode = AppearanceThemeMode.entries.firstOrNull { it.rawValue == modeRaw },
              accentArgb = resolveProfileAccentArgb(entries),
            ),
          )
        }

        "no_durable_identity" -> {
          GatewayAppearancePreferencesRead.NoDurableIdentity
        }

        else -> {
          GatewayAppearancePreferencesRead.Unavailable
        }
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (rejected: GatewayRequestRejected) {
      if (rejected.isUnsupportedGatewayMethod(method)) {
        GatewayAppearancePreferencesRead.Unsupported
      } else {
        GatewayAppearancePreferencesRead.Unavailable
      }
    } catch (_: Throwable) {
      GatewayAppearancePreferencesRead.Unavailable
    } finally {
      publishAppearancePreferences(gatewayScope, lease, refreshGeneration) {
        if (pinGrant != null) personalSessionPinAccessState.value = verifiedPins ?: PersonalSessionPinAccess.ReadOnly
      }
    }
  }

  private fun personalPinGrant(
    hello: GatewayHelloSummary,
    scopes: List<String>,
  ): PersonalSessionPinAccess.Verified? {
    if (hello.authRole != "operator" || PERSONAL_SESSION_PINS_CAPABILITY !in hello.capabilities.orEmpty() ||
      !hello.methods.orEmpty().containsAll(setOf(GatewayMethod.SessionsPatch.rawValue, GatewayMethod.UsersPrefsGet.rawValue))
    ) {
      return null
    }
    // A session-only writer also needs a named operator, not the shared Gateway owner.
    val namedOperator = hello.authSessionCap != null || hello.profileActivityViewerId?.let { it.isNotBlank() && it != "gateway-owner" } == true
    return when {
      operatorScopesAllowWrite(scopes) -> PersonalSessionPinAccess.Verified(ownSessionsOnly = false)
      "operator.sessions.write" in scopes && namedOperator -> PersonalSessionPinAccess.Verified(ownSessionsOnly = true)
      else -> null
    }
  }

  private suspend fun refreshCurrentProfileId(
    gatewayScope: GatewayDataScope,
    lease: GatewaySession.RequestLease,
  ): String? =
    try {
      val res =
        requestAppearancePreference(
          gatewayScope,
          lease,
          GatewayMethod.UsersSelf.rawValue,
          "{}",
        )
      val profileId =
        json
          .parseToJsonElement(res)
          .asObjectOrNull()
          ?.get("profile")
          .asObjectOrNull()
          ?.get("id")
          .asStringOrNull()
      lease.commitIfCurrent {
        publishGatewayData(gatewayScope) {
          prefs.saveGatewayProfileId(gatewayScope.stableId, profileId)
          chat.setReactionViewerId(profileId)
        }
      }
      profileId
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Throwable) {
      null
    }

  private suspend fun writeProfileAppearancePreference(
    gatewayScope: GatewayDataScope,
    lease: GatewaySession.RequestLease,
    preferenceScope: AppearancePreferenceScope,
    key: String,
    value: String?,
  ): Boolean =
    try {
      val params =
        buildJsonObject {
          put(
            "entries",
            buildJsonObject { put(key, value?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull) },
          )
        }
      val res =
        requestAppearancePreference(
          gatewayScope,
          lease,
          GatewayMethod.UsersPrefsSet.rawValue,
          params.toString(),
          preferenceScope,
        )
      val root = json.parseToJsonElement(res).asObjectOrNull()
      (root?.get("status") as? JsonPrimitive)?.contentOrNull == "ok"
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Throwable) {
      false
    }

  private suspend fun writePendingProfileAppearancePreference(
    gatewayScope: GatewayDataScope,
    lease: GatewaySession.RequestLease,
    preferenceScope: AppearancePreferenceScope,
    key: String,
    value: String?,
  ): Boolean {
    val writeMutex = appearancePreferenceWriteMutexes[key] ?: return false
    return writeMutex.withLock {
      val owner = appearancePreferenceScopeOwner
      if (
        owner?.scope != preferenceScope ||
        owner.deviceLocal ||
        owner.generation != gatewayScope.generation ||
        !owner.lease.isCurrent()
      ) {
        return@withLock false
      }
      var pending = emptyMap<String, String?>()
      val pendingScopePrepared =
        publishAppearancePreferences(gatewayScope, lease) {
          if (appearancePreferenceScopeOwner?.scope == preferenceScope) {
            pending =
              prefs.pendingAppearancePreferenceEntries(preferenceScope)
          }
        }
      if (!pendingScopePrepared) {
        return@withLock false
      }
      if (key !in pending || pending[key] != value) return@withLock false
      if (!writeProfileAppearancePreference(gatewayScope, lease, preferenceScope, key, value)) return@withLock false
      publishAppearancePreferences(gatewayScope, lease) {
        if (appearancePreferenceScopeOwner?.scope == preferenceScope) {
          prefs.completePendingAppearancePreferenceWrite(key, value, preferenceScope)
        }
      }
      true
    }
  }

  internal fun appearancePreferenceScopeForEdit(): AppearancePreferenceScope? {
    val gatewayScope = captureGatewayDataScope()
    val gatewayStableId = gatewayScope?.stableId ?: chatCacheGatewayId()
    // Every hello retires the old profile under the socket lock. Observe it
    // before queuing edits; only this socket's profile lookup can bind them again.
    gatewayScope?.let { operatorSession.captureRequestLease(it.stableId) }
    return appearancePreferenceScopeOwner
      ?.takeIf { it.scope.gatewayStableId == gatewayStableId && !it.deviceLocal }
      ?.scope
  }

  /** Writes one normalized appearance preference already queued for a writable profile. */
  suspend fun setProfileAppearancePreference(
    key: String,
    value: String?,
  ): Boolean {
    val gatewayScope = captureGatewayDataScope() ?: return false
    val owner =
      appearancePreferenceScopeOwner?.takeIf {
        !it.deviceLocal &&
          it.scope.profileId != null &&
          it.scope.gatewayStableId == gatewayScope.stableId &&
          it.generation == gatewayScope.generation &&
          it.lease.isCurrent()
      } ?: return false
    val written =
      writePendingProfileAppearancePreference(gatewayScope, owner.lease, owner.scope, key, value)
    if (written && key == "ui.accent") refreshBrandingFromGateway()
    return written
  }

  /** One connection for a chat detail, so a reconnect never redirects its answer or its action. */
  internal fun captureChatRequestLease(gatewayStableId: String): GatewaySession.RequestLease? =
    when (mode) {
      NodeRuntimeMode.Live -> {
        operatorSession.captureRequestLease(gatewayStableId)
      }

      NodeRuntimeMode.ScreenshotFixture -> {
        GatewaySession.RequestLease(endpointStableId = AndroidScreenshotFixture.gatewayId) { method, paramsJson, _, withEnqueue ->
          withEnqueue {}
          screenshotRequester(method, paramsJson)
        }
      }
    }

  /** Loads the bounded uncommitted checkout snapshot for the native Review viewer. */
  suspend fun loadSessionDiff(
    sessionKey: String,
    agentId: String?,
    expectedGatewayStableId: String,
  ): SessionDiffSnapshot {
    require(sessionKey.isNotBlank()) { "Select a conversation to review its changes." }
    val gatewayScope =
      captureGatewayDataScope()
        ?: throw IllegalStateException("Connect to the conversation's gateway to review changes.")
    if (gatewayScope.stableId != expectedGatewayStableId) {
      throw CancellationException("The conversation's gateway changed.")
    }
    val params =
      buildJsonObject {
        put("sessionKey", JsonPrimitive(sessionKey))
        agentId?.takeIf { it.isNotBlank() }?.let { put("agentId", JsonPrimitive(it)) }
        put("scope", JsonPrimitive("uncommitted"))
      }
    val payload = requestGatewayData(gatewayScope, GatewayMethod.SessionsDiff.rawValue, params.toString(), timeoutMs = 30_000)
    val snapshot = withContext(Dispatchers.Default) { json.decodeFromString<SessionDiffSnapshot>(payload) }
    if (!isGatewayDataScopeCurrent(gatewayScope)) throw CancellationException("gateway scope changed")
    check(snapshot.sessionKey == sessionKey) { "The gateway returned changes for a different conversation." }
    return snapshot
  }

  internal suspend fun readSessionPageAccess(
    sessionKey: String,
    agentId: String?,
  ): SessionPageAccess {
    val gatewayScope = captureGatewayDataScope() ?: return SessionPageAccess.Open
    val params =
      buildJsonObject {
        put("key", JsonPrimitive(sessionKey))
        agentId?.takeIf { it.isNotBlank() }?.let { put("agentId", JsonPrimitive(it)) }
      }
    return readSessionPageAccess { requestGatewayData(gatewayScope, GatewayMethod.SessionsDescribe.rawValue, params.toString()) }
  }

  /** Finds the one chat that [lookup] matches, or null when the Gateway has no single match. */
  internal suspend fun resolveSession(lookup: JsonObject): String? {
    val gatewayScope = captureGatewayDataScope() ?: return null
    return requestGatewayObject(gatewayScope, "sessions.resolve", lookup.toString())?.get("key").asStringOrNull()
  }

  /** Lists one directory of the active agent's workspace (read-only RPC). */
  suspend fun listWorkspaceFiles(
    path: String?,
    offset: Int? = null,
  ): GatewayWorkspaceListing {
    val params =
      buildJsonObject {
        put("agentId", JsonPrimitive(workspaceAgentId()))
        if (!path.isNullOrEmpty()) put("path", JsonPrimitive(path))
        if (offset != null && offset > 0) put("offset", JsonPrimitive(offset))
      }
    val res = operatorSession.request("agents.workspace.list", params.toString())
    return parseWorkspaceListing(json.parseToJsonElement(res))
      ?: throw IllegalStateException("agents.workspace.list returned no listing")
  }

  /** Fetches one workspace file preview (UTF-8 text or base64 image). */
  suspend fun fetchWorkspaceFile(path: String): GatewayWorkspaceFile {
    val params =
      buildJsonObject {
        put("agentId", JsonPrimitive(workspaceAgentId()))
        put("path", JsonPrimitive(path))
      }
    val res = operatorSession.request("agents.workspace.get", params.toString(), timeoutMs = 30_000)
    return parseWorkspaceFile(json.parseToJsonElement(res))
      ?: throw IllegalStateException("agents.workspace.get returned no file")
  }

  private fun workspaceAgentId(): String = resolveActiveAgentId().ifEmpty { "main" }

  private suspend fun refreshAgentsFromGateway(
    gatewayScope: GatewayDataScope,
    methods: GatewayMethodsSnapshot,
  ) {
    val selectionSequence = chatSelectionSeq.get()
    try {
      val root = requestGatewayObject(gatewayScope, "agents.list", "{}") ?: error("Invalid agent roster")
      val defaultAgentId = root["defaultId"].asStringOrNull()?.trim().orEmpty()
      val agents = parseGatewayAgentSummaries(root)
      publishGatewayData(gatewayScope) {
        if (!isGatewayMethodsSnapshotCurrent(methods)) return@publishGatewayData
        // Initial discovery must finish even if a notification selects a conversation while waiting.
        if (operatorConnected && chatSelectionSeq.get() != selectionSequence) return@publishGatewayData
        updateGatewayDefaultAgentId(defaultAgentId)
        _gatewayAgents.value = agents
        val selectable = agents.selectableAgents()
        selectedChatAgentId = selectedChatAgentId?.takeIf { id -> selectable.any { it.id == id } }
        val targetAgentId =
          selectedChatAgentId
            ?: defaultAgentId.takeIf { id -> selectable.any { it.id == id } }
            ?: selectable.firstOrNull()?.id
        if (targetAgentId == null) {
          publishAgentDiscoveryUnavailable("No agents available for this role")
          return@publishGatewayData
        }
        val initializing = !operatorConnected
        val key = prepareMainSessionKey(targetAgentId, if (initializing) MainSessionUpdate.Prepare else MainSessionUpdate.Sync)
        if (initializing) {
          completeOperatorConnection()
          // A retry must adopt and recover Chat even when its canonical key did not change.
          chat.onGatewayConnected(mainSessionBinding(key))
        }
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      publishGatewayData(gatewayScope) {
        if (!operatorConnected && isGatewayMethodsSnapshotCurrent(methods)) {
          publishAgentDiscoveryUnavailable("Couldn't load available agents. Retry the Gateway connection.")
        }
      }
    }
  }

  private suspend fun refreshModelCatalogFromGateway(
    legacyHint: Boolean = false,
    statusOnly: Boolean = false,
  ) {
    val gatewayScope: GatewayDataScope
    val agentId: String?
    val attempt =
      synchronized(gatewayDataScopeLock) {
        gatewayScope = captureGatewayDataScope() ?: return
        agentId = selectedChatAgentId
        if (legacyHint && modelCatalogRefresh != null) {
          legacyMetadataRefreshPending = true
          return
        }
        if (statusOnly) {
          modelCatalogRefresh?.let {
            it.statusRequested = true
            return
          }
          if (!modelCatalogNeedsStatusRefresh) return
        }
        if (!operatorConnected) {
          _modelCatalog.value = emptyList()
          _modelAuthProviders.value = emptyList()
          _providerSignInMethods.value = emptyList()
          return
        }
        ModelCatalogRefresh(modelCatalogRefreshGuard.begin()).also { modelCatalogRefresh = it }
      }
    val refreshGeneration = attempt.generation
    try {
      val params = buildJsonObject { if (agentId != null) put("agentId", JsonPrimitive(agentId)) }
      val catalog = parseGatewayModelCatalog(requestGatewayObject(gatewayScope, "models.list", params.toString()))
      modelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _modelCatalog.value = catalog.models
        modelCatalogNeedsStatusRefresh = catalog.refreshFailed || catalog.hasPendingProviders
      }
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      modelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        modelCatalogNeedsStatusRefresh = true
      }
      Log.w("OpenClawRuntime", "Model catalog refresh failed: ${err::class.java.simpleName}")
    } finally {
      modelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        modelCatalogRefresh = null
        if (attempt.statusRequested && modelCatalogNeedsStatusRefresh) {
          launchGatewayRefresh { refreshModelCatalogFromGateway(statusOnly = true) }
        }
      }
    }
  }

  private suspend fun refreshProviderModelsFromGateway(
    refresh: Boolean = false,
    statusOnly: Boolean = false,
    legacyHint: Boolean = false,
  ) {
    val gatewayScope: GatewayDataScope
    val agentId: String?
    val attempt =
      synchronized(gatewayDataScopeLock) {
        gatewayScope = captureGatewayDataScope() ?: return
        agentId = selectedChatAgentId
        if (legacyHint && providerModelCatalogRefresh != null) {
          legacyMetadataRefreshPending = true
          return
        }
        if (statusOnly) {
          providerModelCatalogRefresh?.let {
            it.statusRequested = true
            return
          }
          if (!providerModelCatalogNeedsStatusRefresh) return
        }
        ModelCatalogRefresh(providerModelCatalogRefreshGuard.begin()).also { providerModelCatalogRefresh = it }
      }
    val refreshGeneration = attempt.generation
    providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
      _providerModelCatalogRefreshing.value = true
    }
    if (!operatorConnected) {
      providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _providerModelCatalog.value = emptyList()
        _modelAuthProviders.value = emptyList()
        _providerSignInMethods.value = emptyList()
        _providerModelCatalogRefreshing.value = false
        providerModelCatalogRefresh = null
      }
      return
    }
    try {
      try {
        val response = requestProviderModelConfig(agentId, refresh) { requestGatewayData(gatewayScope, "models.list", it) }
        val catalog = parseGatewayModelCatalog(json.parseToJsonElement(response).asObjectOrNull())
        providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
          // The Gateway owns compatible inventory; an empty result can revoke old choices.
          _providerModelCatalog.value = catalog.models
          providerModelCatalogNeedsStatusRefresh = catalog.refreshFailed || catalog.hasPendingProviders
          _providerModelCatalogErrorText.value =
            if (catalog.refreshFailed) nativeText("Some providers didn’t refresh") else null
        }
      } catch (err: CancellationException) {
        throw err
      } catch (err: Throwable) {
        providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
          providerModelCatalogNeedsStatusRefresh = err !is ProviderModelConfigUnsupported
          _providerModelCatalogErrorText.value =
            if (err is ProviderModelConfigUnsupported) {
              nativeText("Update your Gateway to view provider model config.")
            } else {
              nativeText("Some providers didn’t refresh")
            }
        }
      }

      // Keep readiness independent from the additive provider-config view so
      // older Gateways still populate provider status while prompting an upgrade.
      try {
        val params = buildJsonObject { if (agentId != null) put("agentId", JsonPrimitive(agentId)) }
        val root = requestGatewayObject(gatewayScope, "models.authStatus", params.toString())
        val providers = parseGatewayModelProviders(root?.get("providers") as? JsonArray)
        val signInMethods = parseProviderSignInMethods(root?.get("providerCapabilities") as? JsonArray)
        providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
          _modelAuthProviders.value = providers
          _providerSignInMethods.value = signInMethods
        }
      } catch (_: Throwable) {
        providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
          if (_providerModelCatalogErrorText.value == null) {
            _providerModelCatalogErrorText.value =
              nativeText("Some providers didn’t refresh")
          }
        }
      }
    } finally {
      providerModelCatalogRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _providerModelCatalogRefreshing.value = false
        providerModelCatalogRefresh = null
        if (attempt.statusRequested && providerModelCatalogNeedsStatusRefresh) {
          launchGatewayRefresh { refreshProviderModelsFromGateway(statusOnly = true) }
        }
      }
    }
  }

  private suspend fun refreshTalkSetupReadinessFromGateway(): GatewayTalkSetupReadiness {
    val refreshGeneration = talkSetupRefreshGuard.begin()
    val gatewayScope = captureGatewayDataScope() ?: return GatewayTalkSetupReadiness.unverified()
    if (!operatorConnected) {
      talkSetupRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _talkSetupReadiness.value = GatewayTalkSetupReadiness.unverified()
      }
      return GatewayTalkSetupReadiness.unverified()
    }
    val readiness =
      try {
        val catalog = requestGatewayObject(gatewayScope, "talk.catalog", "{}")
        // talk.config selects native stt-tts versus realtime. A failed read must not
        // fall back to the realtime catalog gate; Talk Mode loads the same config itself.
        val talkConfig =
          try {
            requestGatewayObject(gatewayScope, "talk.config", "{}")?.get("config").asObjectOrNull()
          } catch (error: CancellationException) {
            throw error
          } catch (_: Throwable) {
            null
          }
        talkSetupReadinessFromGateway(catalog, talkConfig)
      } catch (error: CancellationException) {
        throw error
      } catch (_: Throwable) {
        GatewayTalkSetupReadiness.unverified(GatewayTalkSetupIssue.CatalogLoadFailed)
      }
    talkSetupRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
      _talkSetupReadiness.value = readiness
    }
    return readiness
  }

  private suspend fun refreshCronFromGateway() {
    val refreshGeneration = cronRefreshGuard.begin()
    val gatewayScope = captureGatewayDataScope() ?: return
    cronRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
      _cronRefreshing.value = true
      _cronErrorText.value = null
    }
    if (!operatorConnected) {
      cronRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _cronStatus.value = GatewayCronStatus(enabled = false, jobs = 0, nextWakeAtMs = null)
        _cronJobs.value = emptyList()
        _cronRefreshing.value = false
      }
      return
    }
    try {
      val statusRoot = requestGatewayObject(gatewayScope, "cron.status", "{}")
      val status =
        GatewayCronStatus(
          enabled = statusRoot.boolean("enabled"),
          jobs = statusRoot.long("jobs")?.toInt() ?: 0,
          nextWakeAtMs = statusRoot.long("nextWakeAtMs"),
          loaded = true,
        )

      val jobs = requestCronJobsSnapshot(gatewayScope)
      val sortedJobs =
        jobs.sortedWith(
          compareBy<GatewayCronJobSummary> { it.nextRunAtMs == null }
            .thenBy { it.nextRunAtMs ?: Long.MAX_VALUE }
            .thenBy { it.id },
        )
      cronRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _cronStatus.value = status
        _cronJobs.value = sortedJobs
      }
    } catch (_: Throwable) {
      cronRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _cronErrorText.value = nativeText("Could not load automations.")
      }
    } finally {
      cronRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _cronRefreshing.value = false
      }
    }
  }

  private suspend fun requestCronJobsSnapshot(
    gatewayScope: GatewayDataScope,
  ): List<GatewayCronJobSummary> {
    val jobs = mutableListOf<GatewayCronJobSummary>()
    var offset = 0
    var skipDeliveryPreviews = true

    suspend fun requestPage(): JsonObject? {
      val listParams =
        buildJsonObject {
          put("includeDisabled", JsonPrimitive(true))
          if (skipDeliveryPreviews) put("includeDeliveryPreviews", JsonPrimitive(false))
          put("limit", JsonPrimitive(CRON_JOBS_PAGE_SIZE))
          put("offset", JsonPrimitive(offset))
          // nextRunAtMs changes as jobs execute; name plus the server's id tie-breaker
          // keeps offsets stable while paging, then we restore scheduler order below.
          put("sortBy", JsonPrimitive("name"))
          put("sortDir", JsonPrimitive("asc"))
        }.toString()
      return try {
        requestGatewayObject(gatewayScope, "cron.list", listParams)
      } catch (err: GatewayRequestRejected) {
        val unsupported =
          err.gatewayError.code == "INVALID_REQUEST" &&
            err.gatewayError.message.contains("unexpected property 'includeDeliveryPreviews'")
        if (!skipDeliveryPreviews || !unsupported) throw err
        skipDeliveryPreviews = false
        requestPage()
      }
    }

    repeat(CRON_JOBS_MAX_PAGES) {
      val listRoot = requestPage()
      val rawJobs = listRoot?.get("jobs") as? JsonArray
      val pageJobs = parseCronJobs(rawJobs)
      val total =
        requireNotNull(listRoot.long("total")) {
          "Gateway did not return a cron jobs total."
        }
      require(total in 0L..CRON_JOBS_MAX_COUNT.toLong()) {
        "Gateway returned an invalid cron jobs total."
      }
      jobs += pageJobs
      require(jobs.size <= CRON_JOBS_MAX_COUNT) { "Gateway returned too many cron jobs." }
      val nextOffset =
        nextCronJobsPageOffset(listRoot, offset, rawJobs?.size ?: 0)
          // Paging is best effort when jobs change mid-refresh; the next refresh picks up omissions.
          ?: return jobs.distinctBy { it.id }
      require(nextOffset <= CRON_JOBS_MAX_COUNT) { "Gateway returned too many cron jobs." }
      offset = nextOffset
    }
    throw IllegalArgumentException("Gateway returned too many cron job pages.")
  }

  private suspend fun loadCronJobDetailFromGateway(request: CronJobDetailRequest) {
    val gatewayScope = captureGatewayDataScope() ?: return
    if (!operatorConnected) {
      cronJobDetailRequestGuard.publishIfCurrent(request) {
        _cronJobDetailState.value = GatewayCronJobDetailState.Error(request.id, GatewayCronJobDetailFailure.Offline)
      }
      return
    }
    try {
      val root = requestGatewayObject(gatewayScope, "cron.get", cronJobGetParams(request.id))
      cronJobDetailRequestGuard.publishIfCurrent(request) {
        _cronJobDetailState.value =
          parseGatewayCronJobDetail(root)?.let(GatewayCronJobDetailState::Loaded)
            ?: GatewayCronJobDetailState.Error(request.id, GatewayCronJobDetailFailure.Failed)
      }
    } catch (err: CancellationException) {
      throw err
    } catch (err: Throwable) {
      cronJobDetailRequestGuard.publishIfCurrent(request) {
        _cronJobDetailState.value = GatewayCronJobDetailState.Error(request.id, cronJobDetailFailure(err))
      }
    }
  }

  private suspend fun loadCronRunHistoryFromGateway(
    request: CronJobDetailRequest,
    olderOffset: Int? = null,
  ) {
    val older = olderOffset != null
    val gatewayScope = captureGatewayDataScope() ?: return
    if (!operatorConnected) {
      cronRunHistoryRequestGuard.publishIfCurrent(request) {
        _cronRunHistoryState.value = _cronRunHistoryState.value.failed(request.id, older)
      }
      return
    }
    try {
      val root =
        requestGatewayObject(
          gatewayScope,
          "cron.runs",
          buildJsonObject {
            put("id", JsonPrimitive(request.id))
            put("limit", JsonPrimitive(CRON_RUNS_PAGE_SIZE))
            olderOffset?.let { put("offset", JsonPrimitive(it)) }
            put("sortDir", JsonPrimitive("desc"))
          }.toString(),
        )
      val page = parseGatewayCronRunPage(root)
      publishGatewayData(gatewayScope) {
        cronRunHistoryRequestGuard.publishIfCurrent(request) {
          _cronRunHistoryState.value = _cronRunHistoryState.value.withPage(request.id, page, older)
        }
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      publishGatewayData(gatewayScope) {
        cronRunHistoryRequestGuard.publishIfCurrent(request) {
          _cronRunHistoryState.value = _cronRunHistoryState.value.failed(request.id, older)
        }
      }
    }
  }

  private fun launchCronAction(
    id: String,
    action: GatewayCronAction,
    perform: suspend (GatewayDataScope, String) -> CronActionResult,
  ) {
    val jobId = id.trim().takeIf { it.isNotEmpty() } ?: return
    if (!operatorAdminScopeAvailable.value) {
      _cronActionState.value =
        GatewayCronActionState.Notice(
          id = jobId,
          message = nativeText("Cron changes require operator.admin access."),
          kind = GatewayCronNoticeKind.Error,
        )
      return
    }
    if (!operatorConnected) {
      _cronActionState.value =
        GatewayCronActionState.Notice(
          id = jobId,
          message = nativeText("Connect the gateway to manage automations."),
          kind = GatewayCronNoticeKind.Error,
        )
      return
    }
    if (_cronActionState.value is GatewayCronActionState.Running) return
    // One mutating RPC at a time keeps button taps and programmatic calls from racing.
    if (!cronActionMutex.tryLock()) {
      if (_cronActionState.value !is GatewayCronActionState.Running) {
        _cronActionState.value =
          GatewayCronActionState.Notice(
            id = jobId,
            message = nativeText("Another cron action is still finishing."),
            kind = GatewayCronNoticeKind.Warning,
          )
      }
      return
    }
    // Publish ownership before returning to Compose so Activity recreation can
    // distinguish a retained Save from dead pending state after process death.
    val actionScope = captureGatewayDataScope()
    if (actionScope == null) {
      cronActionMutex.unlock()
      return
    }
    val started =
      publishGatewayData(actionScope) {
        _cronActionState.value = GatewayCronActionState.Running(id = jobId, action = action)
      }
    if (!started) {
      cronActionMutex.unlock()
      return
    }
    scope.launch {
      var completionState: GatewayCronActionState? = null
      try {
        val result = perform(actionScope, jobId)
        val deleted = action == GatewayCronAction.Delete && result.kind == GatewayCronNoticeKind.Success
        if (deleted) {
          clearDeletedCronSelection(jobId)
        }
        if (result.refresh) {
          refreshCronFromGateway()
          if (!deleted) reloadCronJobIfSelected(jobId)
        }
        completionState =
          result.message?.let { message ->
            GatewayCronActionState.Notice(
              id = jobId,
              message = message,
              kind = result.kind,
              deleted = deleted,
              runNotStarted = result.runNotStarted,
            )
          } ?: GatewayCronActionState.Idle
      } catch (err: CancellationException) {
        throw err
      } catch (err: Throwable) {
        if (isCronJobRevisionConflict(err) || (action == GatewayCronAction.Run && err !is GatewayRequestDefinitiveFailure)) {
          reloadCronJobIfSelected(jobId)
        }
        if (action == GatewayCronAction.Create && err !is GatewayRequestDefinitiveFailure) refreshCronFromGateway()
        completionState = cronActionFailureNotice(jobId, action, err).copy(action = action)
      } finally {
        cronActionMutex.unlock()
        val notice = completionState
        if (notice != null) {
          publishGatewayData(actionScope) {
            _cronActionState.value = notice
          }
        }
      }
    }
  }

  private fun reloadCronJobIfSelected(jobId: String) {
    // Ownership checks and loading publication stay under each guard's lock;
    // navigation that wins afterward invalidates these requests before publish.
    val detailRequest =
      cronJobDetailRequestGuard.beginIfCurrent(jobId) { request ->
        _cronJobDetailState.value = GatewayCronJobDetailState.Loading(request.id)
      }
    val historyRequest =
      cronRunHistoryRequestGuard.beginIfCurrent(jobId) { request ->
        _cronRunHistoryState.value = _cronRunHistoryState.value.loading(request.id)
      }
    detailRequest?.let { scope.launch { loadCronJobDetailFromGateway(it) } }
    historyRequest?.let { scope.launch { loadCronRunHistoryFromGateway(it) } }
  }

  private fun clearDeletedCronSelection(jobId: String) {
    // A completed delete can race navigation to another job. Clear only state
    // still owned by the deleted id so the newer detail/history survives.
    cronJobDetailRequestGuard.cancelIfCurrent(jobId) {
      _cronJobDetailState.value = GatewayCronJobDetailState.Idle
    }
    cronRunHistoryRequestGuard.cancelIfCurrent(jobId) {
      _cronRunHistoryState.value = GatewayCronRunHistoryState.Idle
    }
  }

  private fun trackQueuedCronRun(
    gatewayScope: GatewayDataScope,
    jobId: String,
    runId: String,
  ) {
    // cron.run acknowledges before lane admission. Track its exact run-log id
    // so only this job stays deduped until terminal evidence or scope retirement.
    scope.launch {
      var completedRun: GatewayCronRunSummary? = null
      while (isGatewayDataScopeCurrent(gatewayScope) && completedRun == null) {
        completedRun =
          try {
            val root =
              requestGatewayObject(
                gatewayScope,
                "cron.runs",
                buildJsonObject {
                  put("id", JsonPrimitive(jobId))
                  put("runId", JsonPrimitive(runId))
                  put("limit", JsonPrimitive(1))
                  put("sortDir", JsonPrimitive("desc"))
                }.toString(),
              )
            parseGatewayCronRunHistory(root?.get("entries") as? JsonArray)
              .firstOrNull { it.runId == runId }
          } catch (err: CancellationException) {
            throw err
          } catch (_: Throwable) {
            if (!isGatewayDataScopeCurrent(gatewayScope)) return@launch
            null
          }
        if (completedRun == null) {
          cronJobDetailRequestGuard.beginIfCurrent(jobId) {}?.let { loadCronJobDetailFromGateway(it) }
          delay(CRON_RUN_TRACKING_POLL_MS)
        }
      }
      if (!isGatewayDataScopeCurrent(gatewayScope)) return@launch

      val pendingCleared =
        withCurrentGatewayData(gatewayScope) {
          pendingCronRunRegistry.finish(jobId, runId) {
            _pendingCronRunJobIds.value = it
          }
        }
      if (!pendingCleared) return@launch

      refreshCronFromGateway()
      reloadCronJobIfSelected(jobId)
    }
  }

  private suspend fun refreshUsageFromGateway() {
    val gatewayScope =
      synchronized(gatewayDataScopeLock) {
        usageIncompleteRetryJob?.cancel()
        usageSummary.beginRefresh()
      } ?: return
    if (refreshUsageOnceFromGateway(gatewayScope) && usageState.value.summary?.refreshing == true) {
      scheduleIncompleteUsageRetry(gatewayScope)
    }
  }

  private suspend fun refreshUsageOnceFromGateway(gatewayScope: GatewayDataScope): Boolean {
    if (!usageSummary.publish(gatewayScope) { it.copy(refreshing = true, errorText = null) }) return false
    if (!operatorConnected) {
      return usageSummary.publish(gatewayScope) { usageSummary.initialState }
    }
    return try {
      val root = requestGatewayObject(gatewayScope, "usage.status", "{}")
      val nextSummary =
        GatewayUsageSummary(
          updatedAtMs = root.long("updatedAt"),
          providers = parseUsageProviders(root?.get("providers") as? JsonArray),
          refreshing = root.boolean("refreshing"),
        )
      usageSummary.publish(gatewayScope) { it.copy(summary = nextSummary) }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      usageSummary.publish(gatewayScope) {
        // Preserve same-identity provider rows across a transient refresh failure.
        it.copy(summary = it.summary?.copy(refreshing = false), errorText = nativeText("Could not load usage."))
      }
    } finally {
      usageSummary.publish(gatewayScope) { it.copy(refreshing = false) }
    }
  }

  private fun scheduleIncompleteUsageRetry(gatewayScope: GatewayDataScope) {
    // Mirrors the shared clients: three delayed retries, cancelled by a new cycle or gateway.
    synchronized(gatewayDataScopeLock) {
      if (!usageSummary.isCurrent(gatewayScope)) return
      usageIncompleteRetryJob?.cancel()
      usageIncompleteRetryJob =
        scope.launch {
          repeat(USAGE_INCOMPLETE_RETRY_LIMIT) {
            delay(USAGE_INCOMPLETE_RETRY_DELAY_MS)
            if (!refreshUsageOnceFromGateway(gatewayScope)) return@launch
            if (usageState.value.summary?.refreshing != true) return@launch
          }
          usageSummary.publish(gatewayScope) {
            // A spent retry budget is a load failure, not "No usage data yet."
            it.copy(summary = it.summary?.copy(refreshing = false), errorText = nativeText("Could not load usage."))
          }
        }
    }
  }

  private suspend fun refreshSkillsFromGateway(): List<GatewaySkillSummary>? {
    val agentId = currentSkillsAgentId()
    val unconfirmed =
      clawHubSkillSearchState.value.releases
        .filterValues { it.stage == GatewayClawHubReleaseStage.Unknown && it.agentId == agentId }
        .keys
    synchronized(gatewayDataScopeLock) {
      if (_skillsAgentId.value != agentId) skillsSummary.reset()
      _skillsAgentId.value = agentId
    }
    return refreshGatewaySummary(
      summary = skillsSummary,
      failureText = nativeText("Could not load skills."),
    ) { gatewayScope ->
      val root = requestGatewayObject(gatewayScope, "skills.status", skillsStatusParams(agentId))
      parseSkillSummaries(root?.get("skills") as? JsonArray).also { skills ->
        settleClawHubInstalls(gatewayScope, unconfirmed, skills)
        if (skills.any { it.availability == GatewaySkillAvailability.WrongPlatform }) scope.launch { refreshGatewayHostPlatform(gatewayScope) }
      }
    }
  }

  private fun currentSkillsAgentId(): String? = resolveAgentIdFromMainSessionKey(chat.sessionKey.value) ?: chat.sessionOwnerAgentId.value ?: gatewayDefaultAgentId.value

  /** A list read after the outcome was lost is the evidence that confirms the install or allows another try. */
  private fun settleClawHubInstalls(
    gatewayScope: GatewayDataScope,
    references: Set<String>,
    skills: List<GatewaySkillSummary>,
  ) {
    if (references.isEmpty()) return
    updateClawHubSkills(gatewayScope) { state ->
      references.fold(state) { next, reference ->
        next.update(reference) { release ->
          when {
            release.stage != GatewayClawHubReleaseStage.Unknown -> release
            skills.clawHubInstall(release.installReference, release.version) != null -> release.copy(stage = GatewayClawHubReleaseStage.Installed(auditDetails = null))
            else -> release.copy(stage = GatewayClawHubReleaseStage.Ready)
          }
        }
      }
    }
  }

  /** The host system only explains a mismatch, so a Gateway that withholds it still lists every skill. */
  private suspend fun refreshGatewayHostPlatform(gatewayScope: GatewayDataScope) {
    if (_gatewayHostPlatform.value != null) return
    val platform =
      try {
        parseGatewayHostPlatform(json.parseToJsonElement(requestGatewayData(gatewayScope, "system-presence", "{}")).asArrayOrNull())
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        null
      }
    publishGatewayData(gatewayScope) { _gatewayHostPlatform.value = platform }
  }

  private suspend fun setSkillEnabledOnGateway(
    skillKey: String,
    enabled: Boolean,
  ) {
    val gatewayScope = captureGatewayDataScope()
    if (gatewayScope == null || !operatorConnected) {
      skillsSummary.update { it.copy(errorText = nativeText("Connect the gateway to update skills.")) }
      return
    }
    if (!operatorAdminScopeAvailable.value) {
      skillsSummary.update { it.copy(errorText = nativeText("This gateway connection needs operator.admin to update skills.")) }
      return
    }
    publishGatewayData(gatewayScope) {
      _skillMutationKeys.value = _skillMutationKeys.value + skillKey
      skillsSummary.update { it.copy(errorText = null) }
    }
    try {
      requestGatewayData(gatewayScope, "skills.update", skillEnabledParams(skillKey, enabled))
      // The Gateway confirms the change before it reloads its settings, so the first list can still be the old one.
      repeat(SKILL_READBACK_LIMIT) { attempt ->
        if (attempt > 0) delay(SKILL_READBACK_DELAY_MS)
        val skill = refreshSkillsFromGateway()?.firstOrNull { it.skillKey == skillKey }
        if (skill == null || skill.disabled != enabled) return
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      publishGatewayData(gatewayScope) {
        skillsSummary.update {
          it.copy(errorText = nativeText(if (enabled) "Could not enable skill." else "Could not disable skill."))
        }
      }
    } finally {
      publishGatewayData(gatewayScope) {
        _skillMutationKeys.value = _skillMutationKeys.value - skillKey
      }
    }
  }

  private inline fun updateClawHubSkills(
    gatewayScope: GatewayDataScope,
    update: (GatewayClawHubSkillSearchState) -> GatewayClawHubSkillSearchState,
  ) {
    publishGatewayData(gatewayScope) { _clawHubSkillSearchState.value = update(_clawHubSkillSearchState.value) }
  }

  private suspend fun searchClawHubSkillsFromGateway(query: String) {
    val normalized = query.trim()
    val searchSeq = clawHubSkillSearchSeq.incrementAndGet()
    val gatewayScope = captureGatewayDataScope() ?: return
    if ("skills.search" !in clawHubSkillMethods.value) return
    updateClawHubSkills(gatewayScope) { it.copy(query = normalized, searching = true, searchFailed = false) }
    val results =
      try {
        parseClawHubSearchResults(requestGatewayData(gatewayScope, "skills.search", clawHubSearchParams(normalized)), json)
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        null
      }
    updateClawHubSkills(gatewayScope) {
      if (clawHubSkillSearchSeq.get() == searchSeq) it.copy(searching = false, results = results, searchFailed = results == null) else it
    }
  }

  private suspend fun reviewClawHubRelease(
    gatewayScope: GatewayDataScope,
    release: GatewayClawHubRelease,
  ) {
    val reviewed =
      try {
        release.withDetail(requestGatewayData(gatewayScope, "skills.detail", clawHubDetailParams(release.installReference)), json)
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        release.copy(stage = GatewayClawHubReleaseStage.LoadFailed)
      }
    updateClawHubSkills(gatewayScope) { state ->
      state.update(release.reference) { if (it.stage == GatewayClawHubReleaseStage.Loading) reviewed else it }
    }
  }

  private suspend fun installClawHubReleaseOnGateway(
    gatewayScope: GatewayDataScope,
    release: GatewayClawHubRelease,
  ) {
    val settled =
      try {
        val receipt =
          requestGatewayObject(
            gatewayScope,
            "skills.install",
            clawHubInstallParams(release.installReference, release.version, release.agentId),
            timeoutMs = CLAWHUB_INSTALL_REQUEST_TIMEOUT_MS,
          )
        // The receipt settles the install. A failed list refresh must not reopen it.
        readClawHubInstall(gatewayScope, release)
        release.copy(version = receipt.nonBlankString("version") ?: release.version, stage = GatewayClawHubReleaseStage.Installed(receipt.nonBlankString("warning")))
      } catch (err: CancellationException) {
        throw err
      } catch (_: GatewayRequestOutcomeUnknown) {
        release.copy(stage = if (readClawHubInstall(gatewayScope, release)) GatewayClawHubReleaseStage.Installed(null) else GatewayClawHubReleaseStage.Unknown)
      } catch (err: GatewayRequestRejected) {
        release.copy(stage = if (readClawHubInstall(gatewayScope, release)) GatewayClawHubReleaseStage.Installed(null) else clawHubRejectionStage(err.gatewayError))
      } catch (_: Throwable) {
        release.copy(stage = GatewayClawHubReleaseStage.Failed(""))
      }
    updateClawHubSkills(gatewayScope) { state ->
      state.update(release.reference) { if (it.stage == GatewayClawHubReleaseStage.Installing) settled else it }
    }
  }

  private suspend fun readClawHubInstall(
    gatewayScope: GatewayDataScope,
    release: GatewayClawHubRelease,
  ): Boolean {
    val skills =
      if (release.agentId == currentSkillsAgentId()) {
        refreshSkillsFromGateway()
      } else {
        try {
          parseSkillSummaries(requestGatewayObject(gatewayScope, "skills.status", skillsStatusParams(release.agentId))?.get("skills") as? JsonArray)
        } catch (err: CancellationException) {
          throw err
        } catch (_: Throwable) {
          null
        }
      }
    return isGatewayDataScopeCurrent(gatewayScope) && skills?.clawHubInstall(release.installReference, release.version) != null
  }

  private suspend fun mutateDevicePairingOnGateway(
    gatewayScope: GatewayDataScope,
    mutation: GatewayDevicePairingMutation,
    expectedDeviceId: String,
  ) {
    publishGatewayData(gatewayScope) {
      _nodesDevicesErrorText.value = null
      _confirmedDevicePairing.value = null
    }
    try {
      // A missing item alone is ambiguous: another operator may have resolved it.
      // Require the exact write acknowledgement plus the canonical list terminal state.
      var definitiveFailure: NativeText? = null
      val mutationAccepted =
        try {
          val result =
            requestGatewayObject(
              gatewayScope = gatewayScope,
              method = mutation.action.method,
              paramsJson = buildGatewayDevicePairingMutationParams(mutation).toString(),
            )
          val targetMatches = result?.get(mutation.action.idKey).asStringOrNull()?.trim() == mutation.targetId
          targetMatches &&
            (
              mutation.action != GatewayDevicePairingAction.Approve ||
                result
                  ?.get("device")
                  .asObjectOrNull()
                  ?.get("deviceId")
                  .asStringOrNull()
                  ?.trim() == expectedDeviceId
            )
        } catch (err: CancellationException) {
          throw err
        } catch (err: GatewayRequestRejected) {
          definitiveFailure = verbatimText(err.gatewayError.message)
          false
        } catch (err: GatewayRequestDefinitiveFailure) {
          definitiveFailure = verbatimText(err.message ?: "Gateway request failed.")
          false
        } catch (_: Throwable) {
          false
        }

      val devicesRoot =
        try {
          requestGatewayObject(gatewayScope, "device.pair.list", "{}")
        } catch (err: CancellationException) {
          throw err
        } catch (_: Throwable) {
          null
        }
      val pending = parsePendingDevices(devicesRoot?.get("pending") as? JsonArray)
      val paired = parsePairedDevices(devicesRoot?.get("paired") as? JsonArray)
      val hasCanonicalList =
        devicesRoot?.get("pending") is JsonArray && devicesRoot["paired"] is JsonArray
      val verified =
        hasCanonicalList &&
          verifyGatewayDevicePairingMutation(
            mutation = mutation,
            expectedDeviceId = expectedDeviceId,
            mutationAccepted = mutationAccepted,
            pending = pending,
            paired = paired,
          )
      publishGatewayData(gatewayScope) {
        if (hasCanonicalList) {
          // Claim the generation only with the canonical post-mutation list in hand and only
          // while this gateway scope is still current: older refreshes that read pre-mutation
          // state are invalidated, a stale mutation from a previous gateway cannot touch the
          // new gateway's refresh, and the mutation takes over the refreshing flag it displaced.
          val refreshGeneration = nodeApprovalRefreshGuard.begin()
          nodeApprovalRefreshGuard.publishIfCurrent(refreshGeneration) {
            _nodesDevicesSummary.value =
              _nodesDevicesSummary.value.copy(
                pendingDevices = pending,
                pairedDevices = paired,
                devicePairingAvailable = true,
              )
            _nodesDevicesRefreshing.value = false
          }
        }
        if (definitiveFailure != null) {
          _nodesDevicesErrorText.value = definitiveFailure
        } else if (!verified) {
          _nodesDevicesErrorText.value = nativeText("Could not verify the device pairing change. Refresh and try again.")
        } else {
          _confirmedDevicePairing.value = mutation
        }
      }
    } finally {
      publishGatewayData(gatewayScope) {
        synchronized(devicePairingMutationLock) {
          if (_devicePairingMutation.value == mutation) {
            _devicePairingMutation.value = null
          }
        }
      }
    }
  }

  private suspend fun refreshNodesDevicesFromGateway() {
    val gatewayScope = captureGatewayDataScope() ?: return
    val approvalContext = captureNodeApprovalContext(gatewayScope)
    val refreshGeneration = nodeApprovalRefreshGuard.begin()
    val refreshStarted =
      nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _nodesDevicesRefreshing.value = true
        _nodesDevicesErrorText.value = null
        _confirmedDevicePairing.value = null
        _nodesDevicesSummary.value = _nodesDevicesSummary.value.withoutExactApprovalRequestIds()
        val pendingFallback = _nodeCapabilityApproval.value.withoutExactRequestId()
        if (pendingFallback != null) {
          _nodeCapabilityApproval.value = pendingFallback
        } else if (
          _nodeCapabilityApproval.value !is GatewayNodeCapabilityApproval.PendingApproval &&
          _nodeCapabilityApproval.value !is GatewayNodeCapabilityApproval.PendingReapproval
        ) {
          _nodeCapabilityApproval.value = GatewayNodeCapabilityApproval.Loading
        }
      }
    if (!refreshStarted) return
    if (!operatorConnected) {
      nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _nodeCapabilityApproval.value = GatewayNodeCapabilityApproval.Loading
        _nodesDevicesSummary.value = emptyNodesDevicesSummary
        _nodesDevicesRefreshing.value = false
      }
      return
    }
    try {
      val nodesRoot = requestGatewayObject(gatewayScope, "node.list", "{}")
      val nodes = parseGatewayNodeList(nodesRoot)
      val selfNodeId = identityStore.loadOrCreate().deviceId
      val approval =
        currentNodeCapabilityApproval(
          nodes = nodes,
          selfNodeId = selfNodeId,
        )
      val selfNodeConnected = nodes.firstOrNull { it.id == selfNodeId }?.connected == true
      val approvalPublished =
        nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
          _nodeCapabilityApproval.value = approval
        }
      if (!approvalPublished) return
      if (approvalContext != null && nodesRoot != null) nodeApproval.refresh(approvalContext, nodesRoot)
      publishGatewayData(gatewayScope) {
        if (selfNodeConnected && !_nodeConnected.value) {
          updateStatus {
            nodeConnectionProblem = null
            _nodeConnected.value = true
            nodeStatusText = "Connected"
          }
        }
      }
      scheduleNodeApprovalCommandRefresh(gatewayScope, refreshGeneration, approval)
      val devicesRoot =
        if (_devicePairingCapabilities.value.canList) {
          try {
            requestGatewayObject(gatewayScope, "device.pair.list", "{}")
          } catch (_: Throwable) {
            null
          }
        } else {
          null
        }
      nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _nodesDevicesSummary.value =
          GatewayNodesDevicesSummary(
            nodes = nodes,
            pendingDevices = parsePendingDevices(devicesRoot?.get("pending") as? JsonArray),
            pairedDevices = parsePairedDevices(devicesRoot?.get("paired") as? JsonArray),
            devicePairingAvailable = devicesRoot != null,
          )
      }
    } catch (_: Throwable) {
      nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _nodesDevicesErrorText.value = nativeText("Could not load nodes and devices.")
      }
    } finally {
      nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
        _nodesDevicesRefreshing.value = false
      }
    }
  }

  private fun scheduleNodeApprovalCommandRefresh(
    gatewayScope: GatewayDataScope,
    refreshGeneration: Long,
    approval: GatewayNodeCapabilityApproval,
  ) {
    val fallback = approval.withoutExactRequestId() ?: return
    scope.launch {
      delay(NODE_APPROVAL_COMMAND_FRESH_MS)
      // Pairing request IDs expire on the Gateway. Age out cached commands before rechecking so
      // recovery never leaves an old exact ID visible when a refresh fails or races disconnect.
      val approvalPublished =
        nodeApprovalRefreshGuard.publishGatewayRefresh(gatewayScope, refreshGeneration) {
          _nodeCapabilityApproval.value = fallback
          _nodesDevicesSummary.value = _nodesDevicesSummary.value.withoutExactApprovalRequestIds()
        }
      if (approvalPublished && operatorConnected) {
        refreshNodesDevicesFromGateway()
      }
    }
  }

  private suspend fun refreshExecApprovalsFromGateway() {
    val gatewayScope = captureGatewayDataScope() ?: return
    val refreshGeneration =
      synchronized(execApprovalsStateLock) {
        val nextGeneration = execApprovalsRefreshSeq.incrementAndGet()
        execApprovalsSnapshotReady = false
        nextGeneration
      }
    publishGatewayData(gatewayScope) {
      mutableExecApprovalInbox.update { it.copy(refreshing = true, errorText = null) }
      // The terminal notice reports an outcome the reviewer has not acknowledged yet.
      // Refresh must not wipe it; it clears on user dismissal, a replacement terminal
      // notice, a re-requested approval with the same id, or gateway teardown.
    }
    if (!operatorConnected) {
      publishGatewayData(gatewayScope) {
        if (execApprovalsRefreshSeq.get() == refreshGeneration) {
          mutableExecApprovalInbox.update { it.copy(approvals = emptyList(), refreshing = false) }
        }
      }
      return
    }
    try {
      // Global discovery supplies only attribution. Display and decision permissions
      // always come from the canonical reviewer projection.
      val discovered = mutableListOf<GatewayExecApprovalSummary>()
      val failedKinds = mutableSetOf<GatewayApprovalKind>()
      for (kind in GatewayApprovalKind.entries) {
        if (!isGatewayDataScopeCurrent(gatewayScope)) return
        val method = "${kind.eventPrefix}.approval.list"
        if (kind != GatewayApprovalKind.Exec && (captureGatewayMethods().approvalRpcFamily != GatewayApprovalRpcFamily.Canonical || gatewayAdvertisesMethod(method) != true)) continue
        try {
          val res = requestGatewayData(gatewayScope, method, "{}")
          discovered += parseGatewayExecApprovalListPayload(res, json, kind)
        } catch (err: CancellationException) {
          throw err
        } catch (_: Throwable) {
          failedKinds += kind
        }
      }
      val existing = mutableExecApprovalInbox.value.approvals.associateBy { it.id }
      val terminalApprovals = mutableListOf<GatewayExecApprovalSnapshot.Terminal>()
      val rows =
        discovered
          .filterNot { it.id in resolvedExecApprovalIds }
          .mapNotNull { row ->
            val methodsSnapshot = captureGatewayMethods()
            val lookup =
              try {
                fetchExecApprovalDetailFromGateway(
                  gatewayScope = gatewayScope,
                  methodsSnapshot = methodsSnapshot,
                  id = row.id,
                  createdAtMs = row.createdAtMs ?: System.currentTimeMillis(),
                )
              } catch (err: CancellationException) {
                throw err
              } catch (_: Throwable) {
                null
              }
            if (lookup is GatewayExecApprovalSnapshot.Terminal) {
              terminalApprovals.add(lookup)
              return@mapNotNull null
            }
            val hydrated =
              (lookup as? GatewayExecApprovalSnapshot.Pending)
                ?.summary
                ?.takeIf { it.kind == row.kind }
                ?.copy(sessionKey = row.sessionKey ?: existing[row.id]?.sessionKey)
                ?: row.copy(errorText = execApprovalLoadDetailsFailureMessage())
            val current = existing[row.id]
            val pendingWrite = pendingExecApprovalWrite(row.id, gatewayScope.stableId)
            if (current == null) {
              hydrated.copy(
                resolvingDecision = pendingWrite?.decision,
                errorText = if (pendingWrite == null) hydrated.errorText else execApprovalOutcomeUnknownMessage(),
              )
            } else {
              hydrated.copy(
                resolvingDecision = current.resolvingDecision ?: pendingWrite?.decision,
                errorText =
                  current.errorText
                    ?: if (pendingWrite?.requestInFlight == false) {
                      execApprovalOutcomeUnknownMessage()
                    } else {
                      hydrated.errorText
                    },
              )
            }
          }
      publishExecApprovalsIfCurrent(
        gatewayScope = gatewayScope,
        refreshGeneration = refreshGeneration,
        rows = rows,
        terminalApprovals = terminalApprovals,
        failedKinds = failedKinds,
      )
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      publishGatewayData(gatewayScope) {
        if (execApprovalsRefreshSeq.get() == refreshGeneration) {
          mutableExecApprovalInbox.update { it.copy(errorText = execApprovalLoadFailureMessage()) }
        }
      }
    } finally {
      publishGatewayData(gatewayScope) {
        if (execApprovalsRefreshSeq.get() == refreshGeneration) {
          mutableExecApprovalInbox.update { it.copy(refreshing = false) }
        }
      }
    }
    reconcilePendingExecApprovalWrites(gatewayScope)
    refreshExecApprovalRecords(gatewayScope)
  }

  /** Restores finished reviews after a restart. The inbox works without them. */
  private suspend fun refreshExecApprovalRecords(gatewayScope: GatewayDataScope) {
    val methodsSnapshot = captureGatewayMethods()
    if (methodsSnapshot.approvalRpcFamily != GatewayApprovalRpcFamily.Canonical || gatewayAdvertisesMethod("approval.history") != true) return
    val records =
      try {
        val response =
          requestGatewayApprovalData(
            gatewayScope = gatewayScope,
            methodsSnapshot = methodsSnapshot,
            method = "approval.history",
            paramsJson = buildJsonObject { put("limit", JsonPrimitive(50)) }.toString(),
          )
        parseGatewayExecApprovalHistory(response, json, identityStore.loadOrCreate().deviceId)
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        return
      }
    publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
      synchronized(execApprovalsStateLock) {
        mutableExecApprovalInbox.update { inbox ->
          val pendingIds = inbox.approvals.mapTo(mutableSetOf()) { it.id }
          inbox.copy(records = mergeExecApprovalRecords(inbox.records, records.filterNot { it.request.id in pendingIds }))
        }
      }
    }
  }

  private suspend fun refreshExecApprovalFromGateway(
    id: String,
    discovered: GatewayExecApprovalSummary? = null,
  ) {
    val gatewayScope = captureGatewayDataScope() ?: return
    if (!operatorConnected) return
    if (id in resolvedExecApprovalIds) return
    try {
      val current = mutableExecApprovalInbox.value.approvals.firstOrNull { it.id == id }
      val methodsSnapshot = captureGatewayMethods()
      val lookup =
        fetchExecApprovalDetailFromGateway(
          gatewayScope = gatewayScope,
          methodsSnapshot = methodsSnapshot,
          id = id,
          createdAtMs = current?.createdAtMs ?: discovered?.createdAtMs ?: System.currentTimeMillis(),
        )
      when (lookup) {
        is GatewayExecApprovalSnapshot.Pending -> {
          if (discovered != null && lookup.summary.kind != discovered.kind) return
          publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
            if (id !in resolvedExecApprovalIds) {
              invalidateExecApprovalRefreshes()
              val pendingWrite = pendingExecApprovalWrite(id, gatewayScope.stableId)
              upsertExecApproval(
                lookup.summary.copy(
                  sessionKey = discovered?.sessionKey ?: current?.sessionKey ?: lookup.summary.sessionKey,
                  resolvingDecision = current?.resolvingDecision ?: pendingWrite?.decision,
                  errorText =
                    current?.errorText
                      ?: pendingWrite
                        ?.takeIf { current == null || !it.requestInFlight }
                        ?.let { execApprovalOutcomeUnknownMessage() },
                ),
              )
            }
          }
        }

        is GatewayExecApprovalSnapshot.Terminal -> {
          publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
            synchronized(execApprovalsStateLock) {
              val notice =
                lookup
                  .takeIf { mutableExecApprovalInbox.value.approvals.any { it.id == id } }
                  ?.let(::gatewayExecApprovalRemoteTerminalNotice)
              markExecApprovalResolved(id, notice, lookup)
            }
          }
        }
      }
    } catch (err: CancellationException) {
      throw err
    } catch (_: Throwable) {
      if (isGatewayDataScopeCurrent(gatewayScope)) {
        refreshExecApprovalsFromGateway()
      }
    }
  }

  private fun GatewayApprovalRpcFamily.method(action: String): String =
    when (this) {
      GatewayApprovalRpcFamily.Canonical -> "approval.$action"
      GatewayApprovalRpcFamily.Legacy -> "exec.approval.$action"
      GatewayApprovalRpcFamily.Unavailable -> throw GatewayApprovalRpcUnavailable()
    }

  private suspend fun fetchExecApprovalDetailFromGateway(
    gatewayScope: GatewayDataScope,
    methodsSnapshot: GatewayMethodsSnapshot,
    id: String,
    createdAtMs: Long?,
  ): GatewayExecApprovalSnapshot {
    val method = methodsSnapshot.approvalRpcFamily.method("get")
    val response =
      requestGatewayApprovalData(
        gatewayScope = gatewayScope,
        methodsSnapshot = methodsSnapshot,
        method = method,
        paramsJson = buildGatewayExecApprovalGetParams(id).toString(),
      )
    return if (methodsSnapshot.approvalRpcFamily == GatewayApprovalRpcFamily.Canonical) {
      parseGatewayExecApprovalGetPayload(response, json, expectedId = id)
    } else {
      parseLegacyGatewayExecApprovalGetPayload(response, json, expectedId = id, createdAtMs = createdAtMs)
    } ?: error("Malformed $method response")
  }

  private suspend fun resolveExecApprovalOnGateway(
    id: String,
    decision: String,
  ) {
    val gatewayScope = captureGatewayDataScope() ?: return
    val methodsSnapshot = captureGatewayMethods()
    var registeredWrite: PendingExecApprovalWrite? = null
    val scopeCurrent =
      publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
        synchronized(execApprovalsStateLock) {
          if (!operatorConnected || id in resolvedExecApprovalIds) return@synchronized
          val currentRows = mutableExecApprovalInbox.value.approvals
          if (currentRows.none { it.id == id && it.resolvingDecision == null }) return@synchronized
          val selected = currentRows.first { it.id == id }
          if (methodsSnapshot.approvalRpcFamily == GatewayApprovalRpcFamily.Unavailable) {
            mutableExecApprovalInbox.update { inbox -> inbox.copy(approvals = inbox.approvals.map { if (it.id == id) it.copy(errorText = execApprovalResolveFailureMessage()) else it }) }
            return@synchronized
          }
          if (decision !in selected.allowedDecisions || decision in selected.externalResolutionDecisions || selected.isExpiredExecApproval()) return@synchronized
          if (selected.kind != GatewayApprovalKind.Exec && methodsSnapshot.approvalRpcFamily != GatewayApprovalRpcFamily.Canonical) return@synchronized
          if (pendingExecApprovalWrites.containsKey(id)) return@synchronized
          val pendingWrite =
            PendingExecApprovalWrite(
              gatewayScope.stableId,
              id,
              decision,
              selected.createdAtMs,
              selected.kind,
              selected.sessionKey,
            )
          pendingExecApprovalWrites[id] = pendingWrite
          registeredWrite = pendingWrite
          invalidateExecApprovalRefreshes()
          mutableExecApprovalInbox.update { inbox ->
            inbox.copy(
              approvals =
                currentRows.map { row ->
                  if (row.id == id) row.copy(resolvingDecision = decision, errorText = null) else row
                },
            )
          }
          // Do not clear the notice here: it reports a different approval's terminal
          // outcome (a same-id write cannot start after its terminal notice retired the
          // row) and must stay visible until the user acknowledges it.
        }
      }
    val pendingWrite = registeredWrite
    if (!scopeCurrent || pendingWrite == null) return
    try {
      val resolution = submitExecApprovalResolution(gatewayScope, methodsSnapshot, id, decision, pendingWrite.kind)
      markExecApprovalWriteRequestFinished(pendingWrite)
      publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
        synchronized(execApprovalsStateLock) {
          if (pendingExecApprovalWrites[id] !== pendingWrite || id in resolvedExecApprovalIds) return@synchronized
          // `applied=false` carries the canonical winner from another surface.
          markExecApprovalResolved(id, gatewayExecApprovalResolutionNotice(resolution))
        }
      }
      if (pendingExecApprovalWrite(id, gatewayScope.stableId) === pendingWrite) {
        reconcileExecApprovalWriteOutcome(gatewayScope, pendingWrite)
      }
    } catch (err: CancellationException) {
      markExecApprovalWriteRequestFinished(pendingWrite)
      reconcileExecApprovalWriteOutcome(gatewayScope, pendingWrite)
      throw err
    } catch (err: Throwable) {
      if (
        err is GatewayRequestRejected &&
        methodsSnapshot.approvalRpcFamily == GatewayApprovalRpcFamily.Legacy &&
        isGatewayExecApprovalAlreadyResolved(err.gatewayError)
      ) {
        // Mirror the success path: the rejection settled the request, so mark it
        // finished first. The epoch-guarded publish below can be skipped by a methods
        // epoch bump, and a write left requestInFlight would never reconcile.
        markExecApprovalWriteRequestFinished(pendingWrite)
        handleLegacyExecApprovalAlreadyResolved(gatewayScope, methodsSnapshot, pendingWrite)
        if (pendingExecApprovalWrite(id, gatewayScope.stableId) === pendingWrite) {
          // A same-endpoint method-catalog replacement rejects stale publishes but does
          // not invalidate the write owner. Read current canonical state so the card
          // cannot remain frozen until a later manual refresh.
          reconcileExecApprovalWriteOutcome(gatewayScope, pendingWrite)
        }
      } else {
        val outcomeUnknown = err !is GatewayRequestDefinitiveFailure && err !is GatewayApprovalRpcUnavailable
        handleExecApprovalResolveFailure(
          gatewayScope = gatewayScope,
          pendingWrite = pendingWrite,
          outcomeUnknown = outcomeUnknown,
        )
        if (outcomeUnknown) reconcileExecApprovalWriteOutcome(gatewayScope, pendingWrite)
      }
    }
  }

  private suspend fun submitExecApprovalResolution(
    gatewayScope: GatewayDataScope,
    methodsSnapshot: GatewayMethodsSnapshot,
    id: String,
    decision: String,
    kind: GatewayApprovalKind,
  ): GatewayExecApprovalResolution {
    val method = methodsSnapshot.approvalRpcFamily.method("resolve")
    val canonical = methodsSnapshot.approvalRpcFamily == GatewayApprovalRpcFamily.Canonical
    val params =
      if (canonical) {
        buildGatewayExecApprovalResolveParams(id, decision, kind)
      } else {
        buildJsonObject {
          put("id", JsonPrimitive(id))
          put("decision", JsonPrimitive(decision))
        }
      }
    val response =
      requestGatewayApprovalData(
        gatewayScope = gatewayScope,
        methodsSnapshot = methodsSnapshot,
        method = method,
        paramsJson = params.toString(),
        preserveWriteFailureAcrossEpoch = true,
      )
    if (canonical) {
      return parseGatewayExecApprovalResolvePayload(response, json, expectedId = id, expectedDecision = decision)
        ?: throw ExecApprovalWriteOutcomeUnknown()
    }
    if (!parseLegacyGatewayExecApprovalResolvePayload(response, json)) throw ExecApprovalWriteOutcomeUnknown()
    val terminal = legacyGatewayExecApprovalTerminal(id, decision) ?: throw ExecApprovalWriteOutcomeUnknown()
    return GatewayExecApprovalResolution(
      applied = false,
      approval = terminal,
      attribution = GatewayExecApprovalResolutionAttribution.Unknown,
    )
  }

  private fun isGatewayExecApprovalAlreadyResolved(error: ErrorShape): Boolean = error.code == "INVALID_REQUEST" && error.details?.reason == "APPROVAL_ALREADY_RESOLVED"

  private fun handleLegacyExecApprovalAlreadyResolved(
    gatewayScope: GatewayDataScope,
    methodsSnapshot: GatewayMethodsSnapshot,
    pendingWrite: PendingExecApprovalWrite,
  ) {
    publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
      synchronized(execApprovalsStateLock) {
        val id = pendingWrite.id
        if (pendingExecApprovalWrites[id] !== pendingWrite) return@synchronized
        val notice =
          id
            .takeIf { mutableExecApprovalInbox.value.approvals.any { row -> row.id == id } }
            ?.let(::gatewayExecApprovalPriorResolutionNotice)
        // The legacy rejection proves only that another verdict won. Retire the
        // exact card without inventing that unavailable winner's decision.
        markExecApprovalResolved(id, notice)
      }
    }
  }

  private fun handleExecApprovalResolveFailure(
    gatewayScope: GatewayDataScope,
    pendingWrite: PendingExecApprovalWrite,
    outcomeUnknown: Boolean,
  ) {
    publishGatewayData(gatewayScope) {
      synchronized(execApprovalsStateLock) {
        val id = pendingWrite.id
        if (pendingExecApprovalWrites[id] !== pendingWrite) return@synchronized
        if (!outcomeUnknown) {
          pendingExecApprovalWrites.remove(id)
        } else {
          pendingWrite.requestInFlight = false
        }
        invalidateExecApprovalRefreshes()
        if (!operatorConnected || id in resolvedExecApprovalIds || mutableExecApprovalInbox.value.approvals.none { it.id == id }) {
          return@synchronized
        }
        val error =
          if (outcomeUnknown) execApprovalOutcomeUnknownMessage() else execApprovalResolveFailureMessage()
        mutableExecApprovalInbox.update { inbox ->
          inbox.copy(
            approvals =
              inbox.approvals.map { row ->
                if (row.id == id) {
                  row.copy(
                    resolvingDecision = pendingWrite.decision.takeIf { outcomeUnknown },
                    errorText = error,
                  )
                } else {
                  row
                }
              },
          )
        }
      }
    }
  }

  private suspend fun reconcilePendingExecApprovalWrites(gatewayScope: GatewayDataScope) {
    if (!operatorConnected) return
    val pendingWrites =
      synchronized(execApprovalsStateLock) {
        pendingExecApprovalWrites.values
          .filter { it.stableId == gatewayScope.stableId && !it.requestInFlight }
          .toList()
      }
    pendingWrites.forEach { reconcileExecApprovalWriteOutcome(gatewayScope, it) }
  }

  private suspend fun reconcileExecApprovalWriteOutcome(
    gatewayScope: GatewayDataScope,
    pendingWrite: PendingExecApprovalWrite,
  ) {
    val shouldReconcile =
      synchronized(execApprovalsStateLock) {
        operatorConnected &&
          pendingExecApprovalWrites[pendingWrite.id] === pendingWrite &&
          !pendingWrite.requestInFlight
      }
    if (!shouldReconcile) return
    val methodsSnapshot = captureGatewayMethods()
    val snapshot =
      try {
        fetchExecApprovalDetailFromGateway(
          gatewayScope = gatewayScope,
          methodsSnapshot = methodsSnapshot,
          id = pendingWrite.id,
          createdAtMs =
            pendingWrite.createdAtMs
              ?: mutableExecApprovalInbox.value.approvals
                .firstOrNull { it.id == pendingWrite.id }
                ?.createdAtMs,
        )
      } catch (err: CancellationException) {
        throw err
      } catch (_: Throwable) {
        return
      }
    publishGatewayApprovalData(gatewayScope, methodsSnapshot) {
      synchronized(execApprovalsStateLock) {
        if (!operatorConnected || pendingExecApprovalWrites[pendingWrite.id] !== pendingWrite) return@synchronized
        when (snapshot) {
          is GatewayExecApprovalSnapshot.Terminal -> {
            markExecApprovalResolved(pendingWrite.id, gatewayExecApprovalRemoteTerminalNotice(snapshot))
          }

          is GatewayExecApprovalSnapshot.Pending -> {
            invalidateExecApprovalRefreshes()
            pendingExecApprovalWrites.remove(pendingWrite.id)
            val row =
              snapshot.summary.copy(
                sessionKey = pendingWrite.sessionKey ?: snapshot.summary.sessionKey,
                resolvingDecision = null,
                errorText = execApprovalStillPendingMessage(),
              )
            val retained = mutableExecApprovalInbox.value.approvals.filterNot { it.id == pendingWrite.id }
            val nextRows =
              (retained + row)
                .filterActiveExecApprovals()
                .sortedBy { it.createdAtMs ?: Long.MAX_VALUE }
            mutableExecApprovalInbox.update { it.withApprovals(nextRows) }
            scheduleExecApprovalExpiryPrune(nextRows)
          }
        }
      }
    }
  }

  private fun markExecApprovalWriteRequestFinished(pendingWrite: PendingExecApprovalWrite) {
    synchronized(execApprovalsStateLock) {
      if (pendingExecApprovalWrites[pendingWrite.id] === pendingWrite) {
        pendingWrite.requestInFlight = false
      }
    }
  }

  private fun replaceGatewayMethods(
    methods: Set<String>?,
    present: Boolean = true,
  ) {
    synchronized(gatewayMethodsLock) {
      // A hello may omit methods, so null alone does not mean disconnected. Retire
      // each live catalog once; repeated failed reconnects must not dismiss offline UI.
      if (!present && !gatewayMethodCatalogPresent) return
      gatewayMethodCatalogPresent = present
      val advertisedMethods = methods.orEmpty()
      gatewayAdvertisedMethods = methods
      _gatewayMethods.value = methods
      chatPermissionSettingsAvailableState.value = chat.canSetSessionPermissionMode()
      gatewayApprovalRpcFamily = selectGatewayApprovalRpcFamily(advertisedMethods)
      _clawHubSkillMethods.value = advertisedMethods intersect CLAWHUB_SKILL_GATEWAY_METHODS
      _sessionCatalogAvailable.value = sessionCatalogAvailableFor(advertisedMethods, _operatorScopes.value)
      _sessionDiffAvailable.value = GatewayMethod.SessionsDiff.rawValue in advertisedMethods
      _desktopObserveAvailable.value = GatewayMethod.DesktopObserve.rawValue in advertisedMethods
      systemAgentChatSupported.value = GatewayMethod.OpenclawChat.rawValue in advertisedMethods
      gatewayMethodsEpoch.update { it + 1 }
    }
  }

  private fun gatewayAdvertisesMethod(method: String): Boolean? = synchronized(gatewayMethodsLock) { gatewayAdvertisedMethods?.let { method in it } }

  private fun replaceGatewayCapabilities(
    capabilities: Set<String>?,
    pinGrant: PersonalSessionPinAccess.Verified? = null,
  ) {
    synchronized(gatewayMethodsLock) {
      gatewayAdvertisedCapabilities = capabilities
      pinGrantIfProfileVerified = pinGrant
      // A new hello advertises the row contract, not a verified profile on this socket.
      personalSessionPinAccessState.value =
        if (PERSONAL_SESSION_PINS_CAPABILITY in capabilities.orEmpty()) PersonalSessionPinAccess.ReadOnly else PersonalSessionPinAccess.Unsupported
      chatPermissionSettingsAvailableState.value = chat.canSetSessionPermissionMode()
    }
  }

  private fun gatewayAdvertisesCapability(capability: String): Boolean? = synchronized(gatewayMethodsLock) { gatewayAdvertisedCapabilities?.let { capability in it } }

  private fun captureGatewayMethods(): GatewayMethodsSnapshot =
    synchronized(gatewayMethodsLock) {
      GatewayMethodsSnapshot(
        approvalRpcFamily = gatewayApprovalRpcFamily,
        epoch = gatewayMethodsEpoch.value,
      )
    }

  private fun isGatewayMethodsSnapshotCurrent(snapshot: GatewayMethodsSnapshot): Boolean = synchronized(gatewayMethodsLock) { snapshot.epoch == gatewayMethodsEpoch.value }

  private fun pendingExecApprovalWrite(
    id: String,
    stableId: String,
  ): PendingExecApprovalWrite? =
    synchronized(execApprovalsStateLock) {
      pendingExecApprovalWrites[id]?.takeIf { it.stableId == stableId }
    }

  private fun upsertExecApproval(row: GatewayExecApprovalSummary) {
    synchronized(execApprovalsStateLock) {
      if (!operatorConnected || row.id in resolvedExecApprovalIds) return
      if (row.isExpiredExecApproval()) return
      val rows = mutableExecApprovalInbox.value.approvals
      val replaced = rows.any { it.id == row.id }
      val nextRows =
        (
          if (replaced) {
            rows.map { current ->
              if (current.id == row.id) {
                row.copy(
                  sessionKey = row.sessionKey ?: current.sessionKey,
                  resolvingDecision = current.resolvingDecision ?: row.resolvingDecision,
                  errorText = current.errorText ?: row.errorText,
                )
              } else {
                current
              }
            }
          } else {
            rows + row
          }
        ).filterActiveExecApprovals()
          .sortedBy { it.createdAtMs ?: Long.MAX_VALUE }
      mutableExecApprovalInbox.update { it.withApprovals(nextRows) }
      scheduleExecApprovalExpiryPrune(nextRows)
    }
  }

  private fun invalidateExecApprovalRefreshes() {
    synchronized(execApprovalsStateLock) {
      execApprovalsRefreshSeq.incrementAndGet()
      mutableExecApprovalInbox.update { it.copy(refreshing = false) }
    }
  }

  private fun markExecApprovalResolved(
    id: String,
    notice: GatewayExecApprovalNotice?,
    terminal: GatewayExecApprovalSnapshot.Terminal? = null,
  ) {
    synchronized(execApprovalsStateLock) {
      resolvedExecApprovalIds.add(id)
      pendingExecApprovalWrites.remove(id)
      execApprovalsRefreshSeq.incrementAndGet()
      // One publication prevents consumers from pairing a terminal notice with its actionable card.
      mutableExecApprovalInbox.update { inbox ->
        inbox.withApprovals(inbox.approvals.filterNot { it.id == id }, notice, listOfNotNull(terminal)).copy(refreshing = false)
      }
      scheduleExecApprovalExpiryPrune(mutableExecApprovalInbox.value.approvals)
    }
  }

  private fun publishExecApprovalsIfCurrent(
    gatewayScope: GatewayDataScope,
    refreshGeneration: Long,
    rows: List<GatewayExecApprovalSummary>,
    terminalApprovals: List<GatewayExecApprovalSnapshot.Terminal>,
    failedKinds: Set<GatewayApprovalKind>,
  ) {
    publishGatewayData(gatewayScope) {
      synchronized(execApprovalsStateLock) {
        if (execApprovalsRefreshSeq.get() == refreshGeneration && operatorConnected) {
          val visibleIds = mutableExecApprovalInbox.value.approvals.mapTo(mutableSetOf()) { it.id }
          val pendingWriteIds =
            pendingExecApprovalWrites.values
              .filter { it.stableId == gatewayScope.stableId }
              .mapTo(mutableSetOf()) { it.id }
          val notice =
            terminalApprovals
              .lastOrNull { it.id in visibleIds || it.id in pendingWriteIds }
              ?.let(::gatewayExecApprovalRemoteTerminalNotice)
          val terminalIds = terminalApprovals.map { it.id }
          resolvedExecApprovalIds.addAll(terminalIds)
          terminalIds.forEach(pendingExecApprovalWrites::remove)
          // A list replaces only its own family; retain failed families from current owner state.
          val retainedRows = mutableExecApprovalInbox.value.approvals.filter { it.kind in failedKinds }
          val nextRows = (rows + retainedRows).filterNot { it.id in resolvedExecApprovalIds }.filterActiveExecApprovals()
          execApprovalsSnapshotReady = failedKinds.isEmpty()
          mutableExecApprovalInbox.update {
            it
              .withApprovals(nextRows, notice, terminalApprovals)
              .copy(errorText = if (failedKinds.isEmpty()) null else execApprovalLoadFailureMessage())
          }
          scheduleExecApprovalExpiryPrune(nextRows)
        }
      }
    }
  }

  private fun scheduleExecApprovalExpiryPrune(rows: List<GatewayExecApprovalSummary>) {
    execApprovalExpiryJob?.cancel()
    execApprovalExpiryJob = null
    val now = System.currentTimeMillis()
    val nextExpiry = rows.mapNotNull { it.expiresAtMs }.filter { it > now }.minOrNull() ?: return
    execApprovalExpiryJob =
      scope.launch {
        delay((nextExpiry - now + 250).coerceAtLeast(0))
        pruneExpiredExecApprovals()
      }
  }

  private fun pruneExpiredExecApprovals() {
    synchronized(execApprovalsStateLock) {
      mutableExecApprovalInbox.update { it.withApprovals(it.approvals.filterActiveExecApprovals()) }
      scheduleExecApprovalExpiryPrune(mutableExecApprovalInbox.value.approvals)
    }
  }

  private fun GatewayExecApprovalSummary.isExpiredExecApproval(nowMs: Long = System.currentTimeMillis()): Boolean = expiresAtMs?.let { it <= nowMs } == true

  private fun List<GatewayExecApprovalSummary>.filterActiveExecApprovals(
    nowMs: Long = System.currentTimeMillis(),
  ): List<GatewayExecApprovalSummary> = filterNot { it.isExpiredExecApproval(nowMs) }

  private fun invalidateNodeCapabilityApprovalState() {
    nodeApproval.invalidate()
    val refreshGeneration = nodeApprovalRefreshGuard.begin()
    nodeApprovalRefreshGuard.publishIfCurrent(refreshGeneration) {
      _nodeCapabilityApproval.value = GatewayNodeCapabilityApproval.Loading
      _nodesDevicesSummary.value = _nodesDevicesSummary.value.withoutExactApprovalRequestIds()
      _nodesDevicesRefreshing.value = false
    }
  }

  private fun currentNodeApprovalSurface(): GatewayNodeApprovalSurface =
    GatewayNodeApprovalSurface(
      capabilities = invokeDispatcher.buildCapabilities().toSet(),
      commands = invokeDispatcher.buildInvokeCommands().toSet(),
      permissions = connectionManager.buildPermissions(),
    )

  private fun captureNodeApprovalContext(gatewayScope: GatewayDataScope): GatewayNodeApprovalContext? {
    val lease = operatorSession.captureRequestLease(gatewayScope.stableId) ?: return null
    val desired = currentNodeApprovalSurface()
    val grantedScopes = _operatorScopes.value
    return GatewayNodeApprovalContext(
      lease = lease,
      selfNodeId = identityStore.loadOrCreate().deviceId,
      scopes = grantedScopes,
      desired = desired,
      commitIfCurrent = { block ->
        withCurrentGatewayData(gatewayScope) {
          if (_operatorScopes.value != grantedScopes || currentNodeApprovalSurface() != desired) return@withCurrentGatewayData false
          block()
          true
        }
      },
    )
  }

  private suspend fun refreshChannelsFromGateway() =
    refreshGatewaySummary(
      summary = channelsSummary,
      failureText = nativeText("Could not load channels."),
    ) { gatewayScope ->
      val root = requestGatewayObject(gatewayScope, "channels.status", """{"probe":false,"timeoutMs":8000}""")
      GatewayChannelsSummary(
        updatedAtMs = root.long("ts"),
        partial = root.boolean("partial"),
        warnings = parseGatewayStringArray(root?.get("warnings") as? JsonArray),
        channels = parseChannelSummaries(root),
      )
    }

  private suspend fun refreshHealthLogsFromGateway() =
    refreshGatewaySummary(
      summary = healthLogsSummary,
      failureText = nativeText("Could not load gateway logs."),
    ) { gatewayScope ->
      val root = requestGatewayObject(gatewayScope, "logs.tail", """{"limit":40,"maxBytes":65536}""")
      val lines = (root?.get("lines") as? JsonArray)?.mapNotNull { it.asStringOrNull() }.orEmpty()
      GatewayHealthLogsSummary(
        fileName =
          root
            .nonBlankString("file")
            ?.substringAfterLast('/')
            ?.substringAfterLast('\\'),
        cursor = root.long("cursor"),
        truncated = root.boolean("truncated"),
        entries = lines.map { parseGatewayLogEntry(it) },
      )
    }

  private fun parseGatewayLogEntry(line: String): GatewayLogEntry {
    val sanitizedLine = sanitizeGatewayLogText(line)
    val root =
      try {
        json.parseToJsonElement(line).asObjectOrNull()
      } catch (_: Throwable) {
        null
      } ?: return GatewayLogEntry(
        time = null,
        level = null,
        subsystem = null,
        message = sanitizedLine.trim().ifEmpty { "Empty log entry" },
        raw = sanitizedLine,
      )
    val meta = root["_meta"].asObjectOrNull()
    val time = root["time"].asStringOrNull() ?: meta?.get("date").asStringOrNull()
    val level = normalizeLogLevel(meta?.get("logLevelName").asStringOrNull() ?: meta?.get("level").asStringOrNull())
    val contextCandidate = root["0"].asStringOrNull() ?: meta?.get("name").asStringOrNull()
    val contextObject = parseMaybeJsonObject(contextCandidate)
    val subsystem =
      contextObject?.get("subsystem").asStringOrNull()
        ?: contextObject?.get("module").asStringOrNull()
        ?: contextCandidate?.takeIf { it.length < 80 && contextObject == null }
    val contextMessage = if (contextObject == null) root["0"].asStringOrNull() else null
    val message =
      root["1"].asStringOrNull()
        ?: root["2"].asStringOrNull()
        ?: contextMessage
        ?: root["message"].asStringOrNull()
        ?: line
    val normalizedMessage =
      sanitizeGatewayLogText(message)
        .trim()
        .replace(Regex("\\s+"), " ")
        .takeUtf16Safe(240)
        .ifEmpty { "Log entry" }
    return GatewayLogEntry(
      time = time,
      level = level,
      subsystem = subsystem?.let(::sanitizeGatewayLogText)?.trim()?.takeIf { it.isNotEmpty() },
      message = normalizedMessage,
      raw = sanitizedLine,
    )
  }

  private fun parseMaybeJsonObject(value: String?): JsonObject? {
    val trimmed = value?.trim().orEmpty()
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null
    return parseJsonParamsObject(trimmed)
  }

  private fun normalizeLogLevel(value: String?): String? {
    val level = value?.trim()?.lowercase().orEmpty()
    return if (level in setOf("trace", "debug", "info", "warn", "error", "fatal")) level else null
  }

  private fun parseUsageProviders(providers: JsonArray?): List<GatewayUsageProviderSummary> =
    providers
      .mapObjects { obj ->
        val displayName = obj.nonBlankString("displayName") ?: return@mapObjects null
        GatewayUsageProviderSummary(
          provider = obj.nonBlankString("provider") ?: displayName,
          displayName = displayName,
          plan = obj.nonBlankString("plan"),
          error = obj.nonBlankString("error"),
          windows = parseUsageWindows(obj["windows"] as? JsonArray),
          billing = parseUsageBilling(obj["billing"] as? JsonArray),
          account = obj.nonBlankString("accountEmail"),
        )
      }

  private fun parseUsageWindows(windows: JsonArray?): List<GatewayUsageWindowSummary> =
    windows
      .mapObjects { obj ->
        val label = obj.nonBlankString("label") ?: return@mapObjects null
        GatewayUsageWindowSummary(
          label = label,
          usedPercent = obj.double("usedPercent"),
          resetAtMs = obj.long("resetAt"),
        )
      }

  private fun parsePendingDevices(devices: JsonArray?): List<GatewayPendingDeviceSummary> =
    devices
      .mapObjects { obj ->
        val requestId = obj.nonBlankString("requestId") ?: return@mapObjects null
        val deviceId = obj.nonBlankString("deviceId") ?: return@mapObjects null
        GatewayPendingDeviceSummary(
          requestId = requestId,
          deviceId = deviceId,
          publicKey = obj.nonBlankString("publicKey"),
          displayName = obj.nonBlankString("displayName"),
          platform = obj.nonBlankString("platform"),
          deviceFamily = obj.nonBlankString("deviceFamily"),
          clientId = obj.nonBlankString("clientId"),
          clientMode = obj.nonBlankString("clientMode"),
          browserOrigin = obj.nonBlankString("browserOrigin"),
          remoteIp = obj.nonBlankString("remoteIp"),
          roles = parseDeviceRoles(obj),
          scopes = parseGatewayStringArray(obj["scopes"] as? JsonArray),
          requestedAtMs = obj.long("ts"),
          repair = obj.boolean("isRepair"),
        )
      }

  private fun parsePairedDevices(devices: JsonArray?): List<GatewayPairedDeviceSummary> =
    devices
      .mapObjects { obj ->
        val deviceId = obj.nonBlankString("deviceId") ?: return@mapObjects null
        val tokenRevocations =
          (obj["tokens"] as? JsonArray).mapObjects { token ->
            if (token.nonBlankString("role") == null) null else token.long("revokedAtMs") != null
          }
        GatewayPairedDeviceSummary(
          deviceId = deviceId,
          displayName = obj.nonBlankString("displayName"),
          remoteIp = obj.nonBlankString("remoteIp"),
          roles = parseDeviceRoles(obj),
          scopes = parseGatewayStringArray(obj["scopes"] as? JsonArray),
          tokenCount = tokenRevocations.size,
          activeTokenCount = tokenRevocations.count { revoked -> !revoked },
          platform = obj.nonBlankString("platform"),
          deviceFamily = obj.nonBlankString("deviceFamily"),
        )
      }

  private fun parseDeviceRoles(device: JsonObject): List<String> {
    val roles = parseGatewayStringArray(device["roles"] as? JsonArray)
    if (roles.isNotEmpty()) return roles
    return listOfNotNull(device.nonBlankString("role"))
  }

  private fun parseChannelSummaries(root: JsonObject?): List<GatewayChannelSummary> {
    val order = parseGatewayStringArray(root?.get("channelOrder") as? JsonArray)
    val labels = parseStringMap(root?.get("channelLabels").asObjectOrNull())
    val channels = root?.get("channels").asObjectOrNull()
    val accounts = root?.get("channelAccounts").asObjectOrNull()
    val ids = (order + channels.orEmpty().keys + accounts.orEmpty().keys).distinct()
    return ids
      .map { id ->
        val summary = channels?.get(id).asObjectOrNull()
        val accountRows =
          (accounts?.get(id) as? JsonArray)
            ?.mapNotNull { it.asObjectOrNull()?.takeIf { account -> account.nonBlankString("accountId") != null } }
            .orEmpty()
        GatewayChannelSummary(
          id = id,
          label = labels[id] ?: channelDisplayLabel(id),
          accountCount = accountRows.size,
          enabled = summary.boolean("enabled") || accountRows.any { it.boolean("enabled") },
          configured = summary.boolean("configured") || accountRows.any { it.boolean("configured") },
          linked = summary.boolean("linked") || accountRows.any { it.boolean("linked") },
          running = summary.boolean("running") || accountRows.any { it.boolean("running") },
          connected = summary.boolean("connected") || accountRows.any { it.boolean("connected") },
          error =
            summary.nonBlankString("lastError")
              ?: accountRows.firstNotNullOfOrNull { it.nonBlankString("lastError") },
          accounts = parseGatewayChannelAccounts(accountRows),
        )
      }.sortedWith(compareByDescending<GatewayChannelSummary> { it.enabled || it.configured }.thenBy { it.label.lowercase() })
  }

  private fun parseStringMap(map: JsonObject?): Map<String, String> =
    map
      ?.mapNotNull { (key, value) ->
        value
          .asStringOrNull()
          ?.trim()
          ?.takeIf { it.isNotEmpty() }
          ?.let { key to it }
      }?.toMap()
      .orEmpty()

  private fun resolveActiveAgentId(): String = resolveAgentIdFromMainSessionKey(_mainSessionKey.value) ?: gatewayDefaultAgentId.value?.trim().orEmpty()
}

internal fun resolveOperatorSessionConnectAuth(
  auth: NodeRuntime.GatewayConnectAuth,
  storedOperatorToken: String?,
): NodeRuntime.GatewayConnectAuth? {
  val explicitToken = auth.token?.trim()?.takeIf { it.isNotEmpty() }
  val explicitPassword = auth.password?.trim()?.takeIf { explicitToken == null && it.isNotEmpty() }
  if (explicitToken == null && explicitPassword == null && storedOperatorToken.isNullOrBlank() && !auth.bootstrapToken.isNullOrBlank()) {
    return null
  }
  return NodeRuntime.GatewayConnectAuth(
    token = explicitToken,
    bootstrapToken = null,
    password = explicitPassword,
  )
}

internal fun operatorSessionUsesStoredDeviceToken(
  auth: NodeRuntime.GatewayConnectAuth,
  storedOperatorToken: String?,
): Boolean = !storedOperatorToken.isNullOrBlank() && auth.token.isNullOrBlank() && auth.password.isNullOrBlank()

internal fun operatorConnectScopesForAuth(
  usesStoredDeviceToken: Boolean,
  storedOperatorScopes: List<String>?,
): List<String> {
  if (usesStoredDeviceToken && storedOperatorScopes != null) {
    return ConnectionManager.operatorScopesForStoredDeviceToken(storedOperatorScopes)
  }
  return ConnectionManager.nativeClientOperatorScopes
}

internal fun normalizeOperatorScopes(scopes: List<String>): List<String> =
  scopes
    .map { it.trim() }
    .filter { it.isNotEmpty() }
    .distinct()
    .sorted()

internal fun backgroundGatewayStableIds(
  entries: List<GatewayRegistryEntry>,
  connectedIds: List<String>,
  activeId: String?,
  foreground: Boolean,
): List<String> {
  if (!foreground) return emptyList()
  val registered = entries.mapTo(mutableSetOf()) { it.stableId }
  return connectedIds.distinct().filter { it != activeId && it in registered }
}

internal data class BackgroundGatewayFleetPlan(
  val disconnectStableIds: List<String>,
  val resolvedEndpoints: Map<String, GatewayEndpoint>,
)

internal fun backgroundGatewayFleetPlan(
  entries: List<GatewayRegistryEntry>,
  connectedIds: List<String>,
  activeId: String?,
  foreground: Boolean,
  existingStableIds: List<String>,
  resolveEndpoint: (GatewayRegistryEntry) -> GatewayEndpoint?,
): BackgroundGatewayFleetPlan {
  val desiredStableIds =
    backgroundGatewayStableIds(
      entries = entries,
      connectedIds = connectedIds,
      activeId = activeId,
      foreground = foreground,
    )
  val desiredSet = desiredStableIds.toSet()
  val entriesByStableId = entries.associateBy(GatewayRegistryEntry::stableId)
  val resolvedEndpoints =
    desiredStableIds
      .mapNotNull { stableId ->
        val entry = entriesByStableId[stableId] ?: return@mapNotNull null
        resolveEndpoint(entry)?.let { stableId to it }
      }.toMap()

  // Discovery gaps remove the current route from resolvedEndpoints, but the desired ID remains.
  // Disconnect only when the user disables, forgets, or focuses the gateway.
  return BackgroundGatewayFleetPlan(
    disconnectStableIds = existingStableIds.filterNot(desiredSet::contains),
    resolvedEndpoints = resolvedEndpoints,
  )
}

internal fun manualGatewayEndpoint(entry: GatewayRegistryEntry): GatewayEndpoint? {
  if (entry.kind != GatewayRegistryEntryKind.MANUAL) return null
  val normalizedHost = entry.host?.trim().orEmpty()
  val normalizedPort = entry.port ?: return null
  if (normalizedHost.isEmpty() || normalizedPort !in 1..65535) return null
  return GatewayEndpoint.manual(
    host = normalizedHost,
    port = normalizedPort,
    tlsEnabled = entry.tls,
    contextPath = entry.contextPath,
  )
}

internal fun gatewayRegistryEntry(
  endpoint: GatewayEndpoint,
  existing: GatewayRegistryEntry?,
): GatewayRegistryEntry {
  val manual = endpoint.stableId.startsWith("manual|")
  return GatewayRegistryEntry(
    stableId = endpoint.stableId,
    kind = if (manual) GatewayRegistryEntryKind.MANUAL else GatewayRegistryEntryKind.DISCOVERED,
    name = endpoint.name,
    host = endpoint.host,
    port = endpoint.port,
    tls = !manual || endpoint.tlsEnabled,
    contextPath = endpoint.contextPath,
    lastConnectedAtMs = existing?.lastConnectedAtMs ?: 0L,
  )
}

/** HTTP(S) base URL serving the connected gateway's Control UI pages. */
internal fun gatewayControlPageBaseUrl(endpoint: GatewayEndpoint): String {
  val scheme = if (endpoint.tlsEnabled) "https" else "http"
  return "$scheme://${formatGatewayAuthority(endpoint.host, endpoint.port)}${endpoint.contextPath}"
}

internal class ProviderModelConfigUnsupported : Exception()

internal suspend fun requestProviderModelConfig(
  agentId: String?,
  refresh: Boolean = false,
  request: suspend (String) -> String,
): String =
  try {
    request(
      buildJsonObject {
        put("view", JsonPrimitive("provider-config"))
        if (agentId != null) put("agentId", JsonPrimitive(agentId))
        if (refresh) put("refresh", JsonPrimitive(true))
      }.toString(),
    )
  } catch (err: GatewayRequestRejected) {
    if (err.gatewayError.code != "INVALID_REQUEST") throw err
    throw ProviderModelConfigUnsupported()
  }

data class GatewayUsageSummary(
  val updatedAtMs: Long?,
  val providers: List<GatewayUsageProviderSummary>,
  val refreshing: Boolean = false,
)

data class GatewayUsageProviderSummary(
  val provider: String,
  val displayName: String,
  val plan: String?,
  val error: String?,
  val windows: List<GatewayUsageWindowSummary>,
  val billing: List<GatewayUsageBilling> = emptyList(),
  val account: String? = null,
)

data class GatewayUsageWindowSummary(
  val label: String,
  val usedPercent: Double?,
  val resetAtMs: Long?,
)

data class GatewayNodesDevicesSummary(
  val nodes: List<GatewayNodeSummary>,
  val pendingDevices: List<GatewayPendingDeviceSummary>,
  val pairedDevices: List<GatewayPairedDeviceSummary>,
  val devicePairingAvailable: Boolean = true,
)

/** Node capability approval state; only pending variants can carry an approval target. */
sealed interface GatewayNodeCapabilityApproval {
  data object Loading : GatewayNodeCapabilityApproval

  data object Unsupported : GatewayNodeCapabilityApproval

  data object Approved : GatewayNodeCapabilityApproval

  data class PendingApproval(
    val requestId: String?,
  ) : GatewayNodeCapabilityApproval

  data class PendingReapproval(
    val requestId: String?,
  ) : GatewayNodeCapabilityApproval

  data object Unapproved : GatewayNodeCapabilityApproval
}

internal fun GatewayNodeCapabilityApproval.withoutExactRequestId(): GatewayNodeCapabilityApproval? =
  when (this) {
    is GatewayNodeCapabilityApproval.PendingApproval -> requestId?.let { GatewayNodeCapabilityApproval.PendingApproval(requestId = null) }
    is GatewayNodeCapabilityApproval.PendingReapproval -> requestId?.let { GatewayNodeCapabilityApproval.PendingReapproval(requestId = null) }
    else -> null
  }

internal fun GatewayNodesDevicesSummary.withoutExactApprovalRequestIds(): GatewayNodesDevicesSummary = copy(nodes = nodes.map { node -> node.copy(approvalState = node.approvalState.withoutExactRequestId() ?: node.approvalState) })

/** Prevents an older gateway response from publishing after a newer refresh begins. */
internal class LatestGatewayRefreshGuard {
  private val lock = Any()
  private var generation = 0L

  fun begin(): Long =
    synchronized(lock) {
      generation += 1
      generation
    }

  fun invalidate() {
    begin()
  }

  fun publishIfCurrent(
    refreshGeneration: Long,
    publish: () -> Unit,
  ): Boolean =
    synchronized(lock) {
      if (refreshGeneration != generation) return@synchronized false
      publish()
      true
    }
}

private fun parseGatewayNodeApprovalState(node: JsonObject): GatewayNodeCapabilityApproval {
  // Only omission identifies a legacy gateway; malformed and future values stay fail-closed.
  if (!node.containsKey("approvalState")) return GatewayNodeCapabilityApproval.Unsupported
  val requestId = node["pendingRequestId"].asStringOrNull()
  return when (node["approvalState"].asStringOrNull()?.trim()?.lowercase()) {
    "approved" -> GatewayNodeCapabilityApproval.Approved
    "pending-approval" -> GatewayNodeCapabilityApproval.PendingApproval(requestId)
    "pending-reapproval" -> GatewayNodeCapabilityApproval.PendingReapproval(requestId)
    "unapproved" -> GatewayNodeCapabilityApproval.Unapproved
    else -> GatewayNodeCapabilityApproval.Loading
  }.withSafeRequestId()
}

private fun GatewayNodeCapabilityApproval.withSafeRequestId(): GatewayNodeCapabilityApproval =
  when (this) {
    is GatewayNodeCapabilityApproval.PendingApproval -> copy(requestId = normalizeGatewayApprovalRequestId(requestId))
    is GatewayNodeCapabilityApproval.PendingReapproval -> copy(requestId = normalizeGatewayApprovalRequestId(requestId))
    else -> this
  }

internal fun nodeConnectFailureNeedsApprovalRefresh(error: ErrorShape): Boolean = error.details?.code == "PAIRING_REQUIRED"

internal fun currentNodeCapabilityApproval(
  nodes: List<GatewayNodeSummary>,
  selfNodeId: String,
): GatewayNodeCapabilityApproval = nodes.firstOrNull { it.id == selfNodeId }?.approvalState?.withSafeRequestId() ?: GatewayNodeCapabilityApproval.Loading

internal fun parseGatewayNodeSummary(item: JsonElement): GatewayNodeSummary? {
  val obj = item.asObjectOrNull() ?: return null
  val id = obj.nonBlankString("nodeId") ?: return null
  return GatewayNodeSummary(
    id = id,
    displayName = obj.nonBlankString("displayName"),
    remoteIp = obj.nonBlankString("remoteIp"),
    version = obj.nonBlankString("version"),
    deviceFamily = obj.nonBlankString("deviceFamily"),
    paired = obj.boolean("paired"),
    connected = obj.boolean("connected"),
    approvalState = parseGatewayNodeApprovalState(obj),
    capabilities = parseGatewayStringArray(obj["caps"] as? JsonArray),
    commands = parseGatewayStringArray(obj["commands"] as? JsonArray),
  )
}

internal fun parseGatewayNodeList(root: JsonObject?): List<GatewayNodeSummary> =
  listOf("nodes", "pending", "paired")
    .flatMap { (root?.get(it) as? JsonArray).orEmpty() }
    .mapNotNull(::parseGatewayNodeSummary)
    .distinctBy { it.id }

data class GatewayNodeSummary(
  val id: String,
  val displayName: String?,
  val remoteIp: String?,
  val version: String?,
  val deviceFamily: String?,
  val paired: Boolean,
  val connected: Boolean,
  val approvalState: GatewayNodeCapabilityApproval,
  val capabilities: List<String>,
  val commands: List<String>,
)

data class GatewayPendingDeviceSummary(
  val requestId: String,
  val deviceId: String,
  val publicKey: String? = null,
  val displayName: String?,
  val platform: String? = null,
  val deviceFamily: String? = null,
  val clientId: String? = null,
  val clientMode: String? = null,
  val browserOrigin: String? = null,
  val remoteIp: String?,
  val roles: List<String>,
  val scopes: List<String>,
  val requestedAtMs: Long?,
  val repair: Boolean,
)

data class GatewayPairedDeviceSummary(
  val deviceId: String,
  val displayName: String?,
  val remoteIp: String?,
  val roles: List<String>,
  val scopes: List<String>,
  val tokenCount: Int,
  val activeTokenCount: Int,
  val platform: String? = null,
  val deviceFamily: String? = null,
)

data class GatewayChannelsSummary(
  val updatedAtMs: Long? = null,
  val partial: Boolean = false,
  val warnings: List<String> = emptyList(),
  val channels: List<GatewayChannelSummary>,
)

data class GatewayChannelSummary(
  val id: String,
  val label: String,
  val accountCount: Int,
  val enabled: Boolean,
  val configured: Boolean,
  val linked: Boolean,
  val running: Boolean,
  val connected: Boolean,
  val error: String?,
  val accounts: List<GatewayChannelAccountSummary> = emptyList(),
)

data class GatewayHealthLogsSummary(
  val fileName: String? = null,
  val cursor: Long? = null,
  val truncated: Boolean = false,
  val entries: List<GatewayLogEntry> = emptyList(),
)

data class GatewayLogEntry(
  val time: String?,
  val level: String?,
  val subsystem: String?,
  val message: String,
  val raw: String,
)

private val gatewayAnsiControlPattern = Regex("\\u001B\\[[0-?]*[ -/]*[@-~]")
private val gatewayEscapedAnsiControlPattern = Regex("""\\u001[Bb]\[[0-?]*[ -/]*[@-~]""")
private val gatewayVisibleSgrPattern = Regex("\\[(?:0|\\d{1,3}(?:;\\d{1,3})*)m(?!])")

internal fun sanitizeGatewayLogText(value: String): String =
  value
    .replace(gatewayAnsiControlPattern, "")
    .replace(gatewayEscapedAnsiControlPattern, "")
    .replace(gatewayVisibleSgrPattern, "")

private fun parseGatewayStringArray(items: JsonArray?): List<String> =
  items
    ?.mapNotNull { it.asStringOrNull()?.trim()?.takeIf { value -> value.isNotEmpty() } }
    .orEmpty()

fun providerDisplayName(provider: String): String =
  when (provider.trim().lowercase()) {
    "openai" -> {
      "OpenAI"
    }

    "openrouter" -> {
      "OpenRouter"
    }

    "codex" -> {
      "Codex"
    }

    "ollama", "ollama-local" -> {
      "Ollama Local"
    }

    else -> {
      gatewayIdentifierDisplayName(provider)
        .replace(" Ai", " AI")
        .ifBlank { "Provider" }
    }
  }

fun channelDisplayLabel(channel: String): String =
  when (channel.trim().lowercase()) {
    "imessage" -> {
      "iMessage"
    }

    "googlechat" -> {
      "Google Chat"
    }

    "whatsapp" -> {
      "WhatsApp"
    }

    else -> {
      gatewayIdentifierDisplayName(channel)
        .ifBlank { "Channel" }
    }
  }

private fun gatewayIdentifierDisplayName(value: String): String =
  value
    .replace('-', ' ')
    .replace('_', ' ')
    .split(' ')
    .filter { it.isNotBlank() }
    .joinToString(" ") { token -> token.replaceFirstChar { it.uppercase() } }
