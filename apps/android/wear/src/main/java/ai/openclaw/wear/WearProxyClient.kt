package ai.openclaw.wear

import ai.openclaw.wear.shared.WearDecodeResult
import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearMessage
import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearProtocolCodec
import ai.openclaw.wear.shared.WearRpcMethod
import android.content.Context
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.tasks.Task
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableStatusCodes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resumeWithException

internal fun interface WearNodeResolver {
  suspend fun reachablePhone(): WearPhoneChange
}

internal fun interface WearMessageTransport {
  suspend fun send(
    nodeId: String,
    path: String,
    data: ByteArray,
  )
}

internal interface WearRpcRequester {
  suspend fun request(
    method: WearRpcMethod,
    params: JsonObject,
    expectedNodeId: String?,
    requirePreferredNode: Boolean = false,
  ): WearRpcResult
}

internal data class WearRpcResult(
  val payload: JsonElement,
  val eventSequence: Long?,
  val sourceNodeId: String,
  val eventStreamId: String? = null,
)

internal data class WearInboundEvent(
  val sourceNodeId: String,
  val sequence: Long,
  val event: WearEventType,
  val payload: JsonElement?,
  val streamId: String? = null,
)

internal class WearProxyException(
  val code: String,
  override val message: String,
  val fromPhone: Boolean = false,
  val phoneRouteRetained: Boolean = false,
) : IllegalStateException(message)

internal data class WearPhoneChange(
  val nodeId: String?,
  val unansweredTalkStart: String? = null,
  val cause: Cause = if (unansweredTalkStart == null) Cause.Availability else Cause.Timeout,
) {
  enum class Cause { Availability, Uncertain, Timeout, SendFailure }

  companion object {
    val Uncertain = WearPhoneChange(null, cause = Cause.Uncertain)
  }
}

internal class WearProxyClient(
  private val nodeResolver: WearNodeResolver,
  private val transport: WearMessageTransport,
) : WearRpcRequester {
  private val pending = ConcurrentHashMap<String, PendingWearRequest>()
  private val preferredPhoneLock = Any()
  private var preferredPhoneGeneration = 0L
  private var registeredPhone: PreferredPhoneRegistration? = null
  private val inboundMutex = Mutex()
  private val mutableEvents =
    MutableSharedFlow<WearInboundEvent>(
      extraBufferCapacity = MAX_BUFFERED_EVENTS,
      onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )

  val events: SharedFlow<WearInboundEvent> = mutableEvents
  private val mutablePreferredPhoneChanges =
    MutableSharedFlow<WearPhoneChange>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
  val preferredPhoneChanges: SharedFlow<WearPhoneChange> = mutablePreferredPhoneChanges

  override suspend fun request(
    method: WearRpcMethod,
    params: JsonObject,
    expectedNodeId: String?,
    requirePreferredNode: Boolean,
  ): WearRpcResult {
    var attemptedPreferredPhone: PreferredPhoneRegistration? = null
    val talkStart = if (method == WearRpcMethod.TalkStart) (params["attemptId"] as? JsonPrimitive)?.contentOrNull else null
    val result =
      withTimeoutOrNull(WearProtocol.RPC_REQUEST_TIMEOUT_MILLIS) {
        // Stateful RPCs stay on the phone that supplied their session/transcript.
        // Rediscovery here could route a shared session key to a different phone.
        val preferredPhone =
          when {
            requirePreferredNode || expectedNodeId == null -> resolvePreferredPhone()
            else -> currentPreferredPhone()?.takeIf { it.nodeId == expectedNodeId }
          }
        val nodeId = expectedNodeId ?: checkNotNull(preferredPhone).nodeId
        if (requirePreferredNode && expectedNodeId != null && preferredPhone?.nodeId != expectedNodeId) {
          throw WearProxyException("phone_changed", "Preferred phone changed during request")
        }
        val attemptedPhone = preferredPhone?.takeIf { it.nodeId == nodeId }
        attemptedPreferredPhone = attemptedPhone
        val requestId = UUID.randomUUID().toString()
        val response = CompletableDeferred<WearMessage.Response>()
        val pendingRequest =
          PendingWearRequest(
            nodeId = nodeId,
            response = response,
            preferredPhone = attemptedPhone,
          )
        check(pending.putIfAbsent(requestId, pendingRequest) == null)
        try {
          try {
            transport.send(
              nodeId = nodeId,
              path = WearProtocol.REQUEST_PATH,
              data =
                WearProtocolCodec.encode(
                  WearMessage.Request(requestId = requestId, method = method, params = params),
                ),
            )
          } catch (error: Throwable) {
            if (error is CancellationException) currentCoroutineContext().ensureActive()
            val change =
              when {
                error.reportsMissingWearPhone() -> WearPhoneChange(null, talkStart, WearPhoneChange.Cause.Availability)
                method == WearRpcMethod.TalkStart -> WearPhoneChange(null, talkStart, WearPhoneChange.Cause.SendFailure)
                else -> WearPhoneChange.Uncertain
              }
            val retained = invalidatePreferredPhone(attemptedPhone, change) != null
            if (change.cause == WearPhoneChange.Cause.SendFailure) {
              throw WearProxyException("live_connection_failed", "Unable to send Watch Live request", phoneRouteRetained = retained)
            }
            throw WearProxyException("phone_unavailable", "Paired phone is unavailable", phoneRouteRetained = retained)
          }
          val envelope = response.await()
          if (
            (expectedNodeId == null || requirePreferredNode || method.requiresPreferredSnapshotSource()) &&
            currentPreferredPhone()?.nodeId != nodeId
          ) {
            throw WearProxyException("phone_changed", "Preferred phone changed during request")
          }
          if (!envelope.ok) {
            val error = envelope.error
            throw WearProxyException(error?.code ?: "unavailable", error?.message ?: "Phone proxy request failed", fromPhone = true)
          }
          WearRpcResult(
            payload = envelope.result ?: buildJsonObject {},
            // Phone and watch can update independently. A missing v1 watermark means
            // unknown, so the next event establishes the legacy phone's live baseline.
            eventStreamId = envelope.eventStreamId,
            eventSequence = envelope.eventSequence,
            sourceNodeId = nodeId,
          )
        } finally {
          pending.remove(requestId, pendingRequest)
        }
      }
    if (result != null) return result

    // MessageClient success only proves the request was queued. A silent phone
    // must be rediscovered just like a node that rejected the send outright.
    val retained = invalidatePreferredPhone(attemptedPreferredPhone, WearPhoneChange(null, talkStart, WearPhoneChange.Cause.Timeout)) != null
    throw WearProxyException("timeout", "Paired phone did not respond", phoneRouteRetained = retained)
  }

  suspend fun handleMessage(
    sourceNodeId: String,
    path: String,
    data: ByteArray,
  ): WearInboundEvent? =
    inboundMutex.withLock {
      val message = (WearProtocolCodec.decode(data) as? WearDecodeResult.Success)?.message ?: return@withLock null
      when {
        path == WearProtocol.RESPONSE_PATH && message is WearMessage.Response -> {
          pending[message.requestId]
            ?.takeIf { it.nodeId == sourceNodeId }
            ?.let { request ->
              // Correlation is the reachability proof. Advance the registration
              // before a concurrently expiring request can invalidate it.
              confirmPreferredPhoneResponse(request.preferredPhone)
              request.response.complete(message)
            }
          null
        }

        path == WearProtocol.EVENT_PATH && message is WearMessage.Event -> {
          if (!acceptEventSource(sourceNodeId)) return@withLock null
          val inbound =
            WearInboundEvent(
              sourceNodeId = sourceNodeId,
              streamId = message.streamId,
              sequence = message.sequence,
              event = message.event,
              payload = message.payload,
            )
          mutableEvents.tryEmit(inbound)
          inbound
        }

        else -> {
          null
        }
      }
    }

  private suspend fun resolvePhoneNode(): String {
    val phone =
      try {
        nodeResolver.reachablePhone()
      } catch (error: Throwable) {
        if (error is CancellationException) currentCoroutineContext().ensureActive()
        throw WearProxyException("phone_unavailable", "Paired phone is unavailable")
      }
    if (phone == WearPhoneChange.Uncertain) throw WearProxyException("phone_ambiguous", "Multiple phones found")
    return phone.nodeId ?: throw WearProxyException("phone_unavailable", "Paired phone is unavailable")
  }

  private suspend fun acceptEventSource(sourceNodeId: String): Boolean =
    try {
      resolvePreferredPhone().nodeId == sourceNodeId
    } catch (err: CancellationException) {
      throw err
    } catch (_: WearProxyException) {
      false
    }

  /** Adopt a unique connected phone, or require rediscovery after an ambiguous capability callback. */
  fun updatePreferredPhone(change: WearPhoneChange) {
    val nodeId = change.nodeId
    val changed =
      synchronized(preferredPhoneLock) {
        val changed = nodeId == null || registeredPhone?.nodeId != nodeId
        preferredPhoneGeneration += 1
        registeredPhone = nodeId?.let { PreferredPhoneRegistration(it, preferredPhoneGeneration) }
        changed
      }
    if (changed) mutablePreferredPhoneChanges.tryEmit(change)
  }

  private suspend fun resolvePreferredPhone(): PreferredPhoneRegistration {
    // Capability callbacks can invalidate the route while discovery suspends.
    // Only a result from the same generation may repopulate it.
    val discoveryGeneration =
      synchronized(preferredPhoneLock) {
        registeredPhone?.let { return it }
        preferredPhoneGeneration
      }
    val resolved = resolvePhoneNode()
    return synchronized(preferredPhoneLock) {
      registeredPhone ?: if (preferredPhoneGeneration == discoveryGeneration) {
        preferredPhoneGeneration += 1
        PreferredPhoneRegistration(resolved, preferredPhoneGeneration).also { registeredPhone = it }
      } else {
        null
      }
    } ?: throw WearProxyException("phone_unavailable", "Paired phone is unavailable")
  }

  private fun currentPreferredPhone(): PreferredPhoneRegistration? =
    synchronized(preferredPhoneLock) {
      registeredPhone
    }

  private fun invalidatePreferredPhone(
    registration: PreferredPhoneRegistration?,
    change: WearPhoneChange,
  ): PreferredPhoneRegistration? {
    if (registration == null) return null
    synchronized(preferredPhoneLock) {
      if (registeredPhone != registration) {
        return registeredPhone?.takeIf { it.nodeId == registration.nodeId }
      }
      preferredPhoneGeneration += 1
      registeredPhone = null
    }
    mutablePreferredPhoneChanges.tryEmit(change)
    return null
  }

  private fun confirmPreferredPhoneResponse(registration: PreferredPhoneRegistration?) {
    if (registration == null) return
    synchronized(preferredPhoneLock) {
      if (registeredPhone == registration) {
        // Any correlated response proves this registration is reachable. Advance
        // it so an older parallel request cannot clear it on a later timeout.
        preferredPhoneGeneration += 1
        registeredPhone = registration.copy(generation = preferredPhoneGeneration)
      }
    }
  }

  private data class PreferredPhoneRegistration(
    val nodeId: String,
    val generation: Long,
  )

  private data class PendingWearRequest(
    val nodeId: String,
    val response: CompletableDeferred<WearMessage.Response>,
    val preferredPhone: PreferredPhoneRegistration?,
  )

  companion object {
    private const val MAX_BUFFERED_EVENTS = 64

    fun create(context: Context): WearProxyClient {
      val appContext = context.applicationContext
      val capabilityClient = Wearable.getCapabilityClient(appContext)
      val messageClient = Wearable.getMessageClient(appContext)
      return WearProxyClient(
        nodeResolver =
          WearNodeResolver {
            selectReachablePhone(
              capabilityClient
                .getCapability(WearProtocol.PHONE_CAPABILITY, CapabilityClient.FILTER_REACHABLE)
                .awaitWearTask()
                .nodes
                .map { node -> WearReachablePhoneNode(id = node.id, isNearby = node.isNearby) },
            )
          },
        transport =
          WearMessageTransport { nodeId, path, data ->
            messageClient.sendMessage(nodeId, path, data).awaitWearTask()
          },
      )
    }
  }
}

internal data class WearReachablePhoneNode(
  val id: String,
  val isNearby: Boolean,
)

internal fun selectReachablePhone(nodes: Collection<WearReachablePhoneNode>): WearPhoneChange {
  if (nodes.isEmpty()) return WearPhoneChange(null)
  val distinctNodes = nodes.distinctBy(WearReachablePhoneNode::id)
  val nearbyNodes = distinctNodes.filter(WearReachablePhoneNode::isNearby)
  val phone = nearbyNodes.ifEmpty { distinctNodes }.singleOrNull() ?: return WearPhoneChange.Uncertain
  return WearPhoneChange(phone.id)
}

private fun WearRpcMethod.requiresPreferredSnapshotSource(): Boolean = this == WearRpcMethod.ProxyStatus || this == WearRpcMethod.SessionsList || this == WearRpcMethod.ChatHistory

internal enum class WearSequenceDecision {
  Accepted,
  AwaitingSnapshot,
  GapOrReset,
}

internal data class WearResponseRequest(
  val responseGeneration: Long,
  val eventGeneration: Long,
)

internal data class WearReadOnlyResponseRequest(
  val eventGeneration: Long,
)

internal class WearEventSequenceTracker {
  private var streamId: String? = null
  private var lastSequence: Long? = null
  private var awaitingSnapshot = false
  private var responseGeneration = 0L
  private var eventGeneration = 0L

  @Synchronized
  fun adoptSnapshot(
    streamId: String?,
    sequence: Long?,
  ) {
    eventGeneration += 1
    val previous = lastSequence
    if (sequence == null || awaitingSnapshot || previous == null || this.streamId != streamId || sequence > previous) {
      lastSequence = sequence
    }
    this.streamId = streamId
    awaitingSnapshot = false
  }

  @Synchronized
  fun accept(
    streamId: String?,
    sequence: Long,
  ): WearSequenceDecision {
    if (awaitingSnapshot) return WearSequenceDecision.AwaitingSnapshot
    val previous = lastSequence
    if (previous == null || (this.streamId == streamId && sequence == previous + 1)) {
      this.streamId = streamId
      lastSequence = sequence
      eventGeneration += 1
      return WearSequenceDecision.Accepted
    }
    // Stream epochs expose phone restarts even when the new process happens to
    // produce the next numeric sequence. Legacy null epochs still use gap detection.
    requireSnapshot()
    return WearSequenceDecision.GapOrReset
  }

  // Only the newest model RPC may mutate UI state. The event generation also
  // rejects legacy unwatermarked responses when live state advanced meanwhile.
  @Synchronized
  fun beginResponseRequest(): WearResponseRequest {
    responseGeneration += 1
    return WearResponseRequest(responseGeneration = responseGeneration, eventGeneration = eventGeneration)
  }

  // Read-only projections may overlap a model request. Their owner supplies
  // feature-local cancellation, while this token only binds the event cursor.
  @Synchronized
  fun beginReadOnlyResponseRequest(): WearReadOnlyResponseRequest = WearReadOnlyResponseRequest(eventGeneration = eventGeneration)

  @Synchronized
  fun invalidateResponseRequests() {
    responseGeneration += 1
  }

  @Synchronized
  fun isResponseCurrent(
    request: WearResponseRequest,
    streamId: String?,
    sequence: Long?,
  ): Boolean {
    if (request.responseGeneration != responseGeneration) return false
    return isEventCursorCurrent(request.eventGeneration, streamId, sequence)
  }

  @Synchronized
  fun isReadOnlyResponseCurrent(
    request: WearReadOnlyResponseRequest,
    streamId: String?,
    sequence: Long?,
  ): Boolean = isEventCursorCurrent(request.eventGeneration, streamId, sequence)

  private fun isEventCursorCurrent(
    requestEventGeneration: Long,
    responseStreamId: String?,
    sequence: Long?,
  ): Boolean {
    if (awaitingSnapshot) return false
    if (this.streamId != responseStreamId) return false
    val currentSequence = lastSequence
    return if (sequence == null) {
      requestEventGeneration == eventGeneration
    } else {
      sequence == currentSequence
    }
  }

  @Synchronized
  fun requireSnapshot() {
    awaitingSnapshot = true
    eventGeneration += 1
  }
}

internal class WearEventSourceTracker {
  private var sourceNodeId: String? = null

  fun adopt(sourceNodeId: String?) {
    this.sourceNodeId = sourceNodeId
  }

  fun changed(sourceNodeId: String): Boolean {
    val previous = this.sourceNodeId
    this.sourceNodeId = sourceNodeId
    return previous != null && previous != sourceNodeId
  }
}

internal class WearEventResyncBuffer {
  // The response watermark splits events already captured by a snapshot from
  // later events that raced its delivery. A bounded overflow reappears as a gap.
  private var events: LinkedHashMap<Pair<String?, Long>, WearInboundEvent>? = null

  @Synchronized
  fun begin() {
    events = LinkedHashMap()
  }

  @Synchronized
  fun start(event: WearInboundEvent) {
    begin()
    append(event)
  }

  @Synchronized
  fun append(event: WearInboundEvent) {
    val buffered = events ?: return
    buffered[event.streamId to event.sequence] = event
    while (buffered.size > MAX_BUFFERED_EVENTS) buffered.remove(buffered.keys.first())
  }

  @Synchronized
  fun drainAfterSnapshot(
    streamId: String?,
    sequence: Long?,
    onCovered: (WearInboundEvent) -> Unit = {},
  ): List<WearInboundEvent> {
    val buffered = events ?: return emptyList()
    events = null
    // A legacy snapshot has no ordering boundary. It already represents
    // pre-response state, so replay could duplicate it; the next live event
    // establishes the new sequence baseline.
    if (sequence == null) return emptyList()
    val (covered, newer) =
      buffered.values
        .filter { it.streamId == streamId }
        .sortedBy(WearInboundEvent::sequence)
        .partition { it.sequence <= sequence }
    covered.forEach(onCovered)
    return newer
  }

  private companion object {
    const val MAX_BUFFERED_EVENTS = 64
  }
}

internal fun Throwable?.reportsMissingWearPhone(): Boolean =
  when ((this as? ApiException)?.statusCode) {
    WearableStatusCodes.TARGET_NODE_NOT_CONNECTED, WearableStatusCodes.INVALID_TARGET_NODE -> true
    else -> false
  }

internal suspend fun <T> Task<T>.awaitWearTask(onUndelivered: (T) -> Unit = {}): T =
  suspendCancellableCoroutine { continuation ->
    addOnSuccessListener { value -> continuation.resume(value) { _, unclaimed, _ -> onUndelivered(unclaimed) } }
    addOnFailureListener { error -> if (continuation.isActive) continuation.resumeWithException(error) }
    addOnCanceledListener { continuation.cancel() }
  }
